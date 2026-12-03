import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { relayInstanceSchema, relaySnapshotSchema } from "@workspace/contracts"
import { Effect, Fiber } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { RelayUnavailableError } from "@/effect/errors"
import { InstanceDirectory } from "@/effect/instance-ids"
import { disposeAppRuntime } from "@/effect/runtime"
import type { AuthenticatedUser } from "@/lib/auth-session"
import type { InstancePortAnswer } from "@/lib/instance-verbs/registry.server"
import type { AccessPermission } from "@/lib/permissions"
import { hearthLanes } from "@/operations/lanes"
import { runOperationPromise } from "@/operations/operation"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertGrant, insertRelay, insertRows, insertUser } from "@/test/seed"

import {
  leaseInstancePort,
  releaseInstancePortLease,
} from "./instance-ports.server"
import {
  addInstancePort,
  removeInstancePort,
  updateInstancePort,
} from "./instance-verbs.server"

const relayId = "1".repeat(12)
const serverId = "a".repeat(12)

type Protocol = "tcp" | "udp" | "both"

type Port = {
  externalPort: number
  id: string
  internalPort: number
  kind: "primary" | "brick" | "custom"
  name: string
  protocol: Protocol
}

type PendingPort = {
  id: "primary"
  internalPort: number
  name: string
  protocol: Protocol
}

type State = {
  container: number
  pending: PendingPort | null
  ports: Array<Port>
}

// The Relay is the boundary: it keeps the game server's ports as it is
// sent them, making its container again for each save, or setting a game
// port aside for its next restart while it runs without one; reserves
// public ports until they're saved or given back; and answers reads from
// what it keeps. It refuses a save derived from other ports than it has,
// and answers one that asks for nothing new without touching anything.
// While a test holds them, its reads wait for the test to let them
// through; while a save is still recreating the container (`stale`), it
// answers reads with the state it had.
const relay = vi.hoisted(() => ({
  ports: [] as Array<Port>,
  pending: null as PendingPort | null,
  desired: "stopped" as "running" | "stopped",
  container: 0,
  leases: new Map<string, { externalPort: number; protocol: string }>(),
  // Every reservation made and every one given back, saved or not.
  nextPort: 30_000,
  nextId: 0,
  failWrite: false,
  held: null as null | Array<() => void>,
  stale: null as null | (State & { reads: number }),
}))

const server = (state: State) => {
  const running = relay.desired === "running"
  const hasPrimary = state.ports.some(({ kind }) => kind === "primary")
  return relayInstanceSchema.parse({
    connectAddress: "play.example.test:25565",
    containerId: `container${state.container}`,
    desiredState: relay.desired,
    directory: "/data/survival",
    game: "Minecraft",
    id: serverId,
    implementation: "paper",
    javaVersion: "21",
    managedByRelay: true,
    name: "Survival",
    observedState: running ? "running" : "stopped",
    ...(state.pending && !hasPrimary
      ? { pendingPrimaryPort: state.pending }
      : {}),
    ports: state.ports,
    service: "survival",
    status: running ? "running" : "exited",
    version: "1.21",
  })
}

const current = (): State => ({
  container: relay.container,
  pending: relay.ports.some(({ kind }) => kind === "primary")
    ? null
    : relay.pending,
  ports: relay.ports,
})

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: Record<string, unknown>
  ) => {
    const held = relay.held
    if (held && operation === "relay.snapshot") {
      await new Promise<void>((resolve) => held.push(resolve))
    }
    switch (operation) {
      case "relay.snapshot": {
        const stale = relay.stale && relay.stale.reads-- > 0 && relay.stale
        return relaySnapshotSchema.parse({
          instances: [server(stale || current())],
          node: {
            arch: "arm64",
            canProvisionInstances: true,
            connectedAt: "2026-01-01T00:00:00.000Z",
            cpu: { cores: 4, loadPercent: 0 },
            docker: { available: true, version: "test" },
            id: "1".repeat(12),
            memory: { totalBytes: 1, usedBytes: 0 },
            name: "Relay",
            platform: "linux",
            storage: { totalBytes: 1, usedBytes: 0 },
            version: "test",
          },
        })
      }
      case "instance.network.ports.reserve": {
        // Asked for again by its ID, one it holds is renewed where it is;
        // one it doesn't is another reservation.
        const previous =
          typeof payload.leaseId === "string"
            ? relay.leases.get(payload.leaseId)
            : undefined
        const id =
          previous && typeof payload.leaseId === "string"
            ? payload.leaseId
            : randomUUID().replaceAll("-", "")
        const externalPort =
          typeof payload.externalPort === "number"
            ? payload.externalPort
            : (previous?.externalPort ?? relay.nextPort++)
        relay.leases.set(id, {
          externalPort,
          protocol: String(payload.protocol),
        })
        return {
          expiresAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
          externalPort,
          id,
          protocol: payload.protocol,
        }
      }
      case "instance.network.ports.release":
        relay.leases.delete(String(payload.leaseId))
        return { released: true }
      case "instance.network.ports.write": {
        if (relay.failWrite) throw new Error("The Relay could not save it")
        type Asked = Omit<Port, "externalPort" | "id" | "kind"> & {
          externalPort?: number
          id?: string
          leaseId?: string
        }
        const asked = payload.ports as Array<Asked>
        const expected = payload.expected as {
          allocations: Array<Port>
          pendingPrimaryPort: PendingPort | null
        } | null
        const now = current()
        const described = (state: Omit<State, "container">) =>
          JSON.stringify([
            state.ports
              .map(
                (port) =>
                  `${port.id} ${port.kind} ${port.name} ${port.internalPort}->${port.externalPort}/${port.protocol}`
              )
              .sort(),
            state.pending &&
              `${state.pending.name} ${state.pending.internalPort}/${state.pending.protocol}`,
          ])
        const respond = (changed: boolean, recreated: boolean) => ({
          changed,
          instance: server(current()),
          recreated,
        })
        const settingAside = (port: Asked) =>
          port.id === "primary" &&
          !now.ports.some(({ kind }) => kind === "primary") &&
          relay.desired === "running"
        if (expected) {
          if (
            described({
              pending: expected.pendingPrimaryPort,
              ports: expected.allocations,
            }) !== described(now)
          ) {
            throw RelayUnavailableError.make({
              code: "state_conflict",
              message:
                "This game server's ports changed after this change read them",
            })
          }
          const asIs = (port: Asked) => {
            const existing = now.ports.find(({ id }) => id === port.id)
            const had = existing ?? (settingAside(port) ? now.pending : null)
            return (
              port.leaseId === undefined &&
              had !== null &&
              had.internalPort === port.internalPort &&
              had.protocol === port.protocol &&
              (existing === undefined || existing.name === port.name)
            )
          }
          if (
            asked.every(asIs) &&
            asked.filter(({ id }) => now.ports.some((p) => p.id === id))
              .length === now.ports.length
          ) {
            return respond(false, false)
          }
        }
        const primary = asked.find(settingAside)
        if (primary) {
          relay.pending = {
            id: "primary",
            internalPort: primary.internalPort,
            name: "Default Server",
            protocol: primary.protocol,
          }
          return respond(true, false)
        }
        // As the Relay claims one: a reservation it doesn't hold has it
        // reserve the port named instead.
        const claim = (
          leaseId: string | undefined,
          named: number | undefined
        ) => {
          const lease = leaseId ? relay.leases.get(leaseId) : undefined
          if (!lease) {
            if (named === undefined) throw new Error("No such reservation")
            return named
          }
          relay.leases.delete(leaseId!)
          return lease.externalPort
        }
        relay.ports = asked.map(({ leaseId, ...port }) => {
          const existing = relay.ports.find(({ id }) => id === port.id)
          return {
            // A game port given now, its Relay picking its public port.
            externalPort:
              existing && leaseId === undefined
                ? existing.externalPort
                : port.id === "primary" && leaseId === undefined
                  ? relay.nextPort++
                  : claim(leaseId, port.externalPort),
            id:
              existing?.id ??
              port.id ??
              `c${String(relay.nextId++).padStart(7, "0")}`,
            internalPort: port.internalPort,
            kind:
              existing?.kind ?? (port.id === "primary" ? "primary" : "custom"),
            name: port.name,
            protocol: port.protocol,
          }
        })
        relay.pending = null
        relay.container++
        return respond(true, true)
      }
    }
    throw new Error(`Relay is offline for ${operation}`)
  },
}))
vi.mock("@/lib/realtime-source.server", () => ({
  publishRealtimeChange: () => undefined,
}))

afterAll(() => disposeAppRuntime())

const member = (id: string, role: "admin" | "user"): AuthenticatedUser => ({
  email: `${id}@example.test`,
  emailVerified: true,
  emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
  id,
  isDevelopmentBypass: false,
  name: id,
  role,
  status: "enabled",
  twoFactorEnabled: false,
})
const admin = { user: member("admin", "admin") }
const at = { id: serverId, relayId }

// What a change of a game server's port answers, as its kind's verb does.
const onServer = (answer: InstancePortAnswer) => {
  if (answer.kind !== "server") throw new Error("Not a game server's answer")
  return answer
}

const startingPorts = (): Array<Port> => [
  {
    externalPort: 25_565,
    id: "primary",
    internalPort: 25_565,
    kind: "primary",
    name: "Default Server",
    protocol: "tcp",
  },
  {
    externalPort: 25_575,
    id: "brick-rcon",
    internalPort: 25_575,
    kind: "brick",
    name: "RCON",
    protocol: "tcp",
  },
  {
    externalPort: 24_454,
    id: "0000abcd",
    internalPort: 24_454,
    kind: "custom",
    name: "Voice chat",
    protocol: "udp",
  },
]

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertRelay(relayId)
  const directory = yield* InstanceDirectory
  yield* directory.claim("server", serverId, relayId)
  yield* insertUser("admin", { role: "admin" })
  relay.ports = startingPorts()
  relay.pending = null
  relay.desired = "stopped"
  relay.container = 0
  relay.stale = null
  relay.leases.clear()
  relay.nextPort = 30_000
  relay.nextId = 0
  relay.failWrite = false
  relay.held = null
})

// Each port as `name internal->public/protocol`.
const described = (port: Port) =>
  `${port.name} ${port.internalPort}->${port.externalPort}/${port.protocol}`
const ports = () => relay.ports.map(described).sort()

const run = <A>(change: () => Promise<A>) =>
  Effect.tryPromise({
    try: change,
    catch: (cause) => cause as { _tag?: string; message: string },
  })

// Runs changes at once, provably together: the Relay holds their reads
// until every one is in flight, its read held or waiting on its lane, and
// then answers them all.
const together = <A>(changes: ReadonlyArray<() => Promise<A>>) =>
  Effect.gen(function* () {
    const held: Array<() => void> = []
    relay.held = held
    const running = yield* Effect.forkChild(
      Effect.all(changes.map(run), { concurrency: "unbounded" })
    )
    yield* Effect.sync(() => held.length + hearthLanes.pending.waiting).pipe(
      Effect.filterOrFail((inFlight) => inFlight >= changes.length),
      Effect.eventually
    )
    relay.held = null
    for (const release of held) release()
    return yield* Fiber.join(running)
  })

describeMysql("one of a game server's ports, added, changed or removed", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "keeps every port but the one it changes, whoever saved them",
      () =>
        Effect.gen(function* () {
          yield* seed

          // Two added at once each land, beside what was there.
          yield* together(
            (["Map", "Metrics"] as const).map(
              (name, index) => () =>
                runOperationPromise(
                  addInstancePort,
                  { ...at, internalPort: 8_100 + index, name, protocol: "tcp" },
                  admin
                )
            )
          )
          // Whichever went first, each has a public port of its own.
          const added = relay.ports.filter(
            ({ id, kind }) => kind === "custom" && id !== "0000abcd"
          )
          assert.deepStrictEqual(
            added.map((port) => `${port.name} ${port.internalPort}/tcp`).sort(),
            ["Map 8100/tcp", "Metrics 8101/tcp"]
          )
          assert.notStrictEqual(added[0]!.externalPort, added[1]!.externalPort)
          assert.deepStrictEqual(
            ports().filter((port) => !/^(Map|Metrics) /u.test(port)),
            startingPorts().map(described).sort()
          )
          assert.strictEqual(relay.leases.size, 0)
          const metrics = added.find(({ name }) => name === "Metrics")!

          // Changed by its name, and removed by its ID: only that one.
          yield* run(() =>
            runOperationPromise(
              updateInstancePort,
              { ...at, port: "Voice chat", protocol: "both" },
              admin
            )
          )
          yield* run(() =>
            runOperationPromise(
              removeInstancePort,
              {
                ...at,
                port: relay.ports.find(({ name }) => name === "Map")!.id,
              },
              admin
            )
          )
          assert.deepStrictEqual(ports(), [
            "Default Server 25565->25565/tcp",
            `Metrics 8101->${metrics.externalPort}/tcp`,
            "RCON 25575->25575/tcp",
            "Voice chat 24454->24454/both",
          ])

          // Its Brick's port and its game port stay.
          for (const port of ["RCON", "primary"]) {
            const refused = yield* Effect.flip(
              run(() =>
                runOperationPromise(removeInstancePort, { ...at, port }, admin)
              )
            )
            assert.strictEqual(refused._tag, "InvalidRequestError")
          }
          assert.lengthOf(relay.ports, 4)
        })
    )

    it.effect("gives back a public port it reserved when the save fails", () =>
      Effect.gen(function* () {
        yield* seed
        relay.failWrite = true

        // A new port, at the public port asked for and at one picked.
        for (const externalPort of [31_000, undefined]) {
          yield* Effect.flip(
            run(() =>
              runOperationPromise(
                addInstancePort,
                {
                  ...at,
                  internalPort: 8_100,
                  name: "Map",
                  protocol: "tcp",
                  ...(externalPort === undefined ? {} : { externalPort }),
                },
                admin
              )
            )
          )
        }
        // The game port moved to another.
        yield* Effect.flip(
          run(() =>
            runOperationPromise(
              updateInstancePort,
              { ...at, externalPort: 31_001, port: "primary" },
              admin
            )
          )
        )
        assert.strictEqual(relay.leases.size, 0)
        assert.deepStrictEqual(ports(), startingPorts().map(described).sort())
      })
    )

    it.effect(
      "saves with a public port its dialog reserved, leaving the dialog to give it back",
      () =>
        Effect.gen(function* () {
          yield* seed
          const instance = { instanceId: serverId, relayId }
          // The dialog reserves one as it opens.
          const lease = yield* run(() =>
            runOperationPromise(
              leaseInstancePort,
              { ...instance, protocol: "tcp" },
              admin
            )
          )
          const held = { externalPort: lease.externalPort, id: lease.id }
          const map = {
            ...at,
            internalPort: 8_100,
            lease: held,
            name: "Map",
            protocol: "tcp" as const,
          }

          // A save that fails reserves no other and keeps the dialog's, so
          // it can be tried again.
          relay.failWrite = true
          yield* Effect.flip(
            run(() => runOperationPromise(addInstancePort, map, admin))
          )
          assert.deepStrictEqual([...relay.leases.keys()], [lease.id])

          // Tried again, it saves at the port the dialog shows.
          relay.failWrite = false
          const added = yield* run(() =>
            runOperationPromise(addInstancePort, map, admin)
          )
          assert.strictEqual(added.port?.externalPort, lease.externalPort)
          assert.include(ports(), `Map 8100->${lease.externalPort}/tcp`)
          assert.strictEqual(relay.leases.size, 0)

          // Closing the dialog gives it back once, which does nothing to
          // the port the save took.
          yield* run(() =>
            runOperationPromise(
              releaseInstancePortLease,
              { ...instance, leaseId: lease.id },
              admin
            )
          )
          assert.include(ports(), `Map 8100->${lease.externalPort}/tcp`)

          // The game port moved to one its dialog reserved, the same way.
          const moved = yield* run(() =>
            runOperationPromise(
              leaseInstancePort,
              { ...instance, externalPort: 31_500, protocol: "tcp" },
              admin
            )
          )
          relay.failWrite = true
          const move = {
            ...at,
            lease: { externalPort: moved.externalPort, id: moved.id },
            port: "primary",
          }
          yield* Effect.flip(
            run(() => runOperationPromise(updateInstancePort, move, admin))
          )
          assert.deepStrictEqual([...relay.leases.keys()], [moved.id])
          relay.failWrite = false
          yield* run(() => runOperationPromise(updateInstancePort, move, admin))
          assert.include(ports(), "Default Server 25565->31500/tcp")
          assert.strictEqual(relay.leases.size, 0)

          // Asking for a public port beside one reserved is refused.
          const both = yield* Effect.flip(
            run(() =>
              runOperationPromise(
                addInstancePort,
                { ...map, externalPort: 32_000 },
                admin
              )
            )
          )
          assert.strictEqual(both._tag, "InvalidRequestError")
        })
    )

    it.effect("takes choosing a public port to choose one", () =>
      Effect.gen(function* () {
        yield* seed
        yield* insertUser("networker")
        const grant = randomUUID()
        yield* insertGrant({
          id: grant,
          relayId,
          resourceId: serverId,
          resourceType: "instance",
          userId: "networker",
        })
        const permissions: ReadonlyArray<AccessPermission> = [
          "instance.network.write",
        ]
        yield* insertRows(
          "access_selection",
          permissions.map((permission) => ({
            access_id: grant,
            selection_kind: "permission",
            selection_key: permission,
          }))
        )
        const networker = { user: member("networker", "user") }

        // Refused before anything is reserved, for a new port or its game
        // port.
        const refusals = yield* Effect.all([
          Effect.flip(
            run(() =>
              runOperationPromise(
                addInstancePort,
                {
                  ...at,
                  externalPort: 31_000,
                  internalPort: 8_100,
                  name: "Map",
                  protocol: "tcp",
                },
                networker
              )
            )
          ),
          Effect.flip(
            run(() =>
              runOperationPromise(
                updateInstancePort,
                { ...at, externalPort: 31_001, port: "primary" },
                networker
              )
            )
          ),
        ])
        assert.deepStrictEqual(
          refusals.map(({ _tag }) => _tag),
          ["PermissionDeniedError", "PermissionDeniedError"]
        )
        assert.deepStrictEqual(ports(), startingPorts().map(described).sort())
        assert.strictEqual(relay.leases.size, 0)

        // One its Relay picks is theirs to add, picked by the save or
        // reserved by their dialog.
        yield* run(() =>
          runOperationPromise(
            addInstancePort,
            { ...at, internalPort: 8_100, name: "Map", protocol: "tcp" },
            networker
          )
        )
        assert.include(ports(), "Map 8100->30000/tcp")
        const instance = { instanceId: serverId, relayId }
        const picked = yield* run(() =>
          runOperationPromise(
            leaseInstancePort,
            { ...instance, protocol: "tcp" },
            networker
          )
        )
        yield* run(() =>
          runOperationPromise(
            addInstancePort,
            {
              ...at,
              internalPort: 8_101,
              lease: { externalPort: picked.externalPort, id: picked.id },
              name: "Metrics",
              protocol: "tcp",
            },
            networker
          )
        )
        assert.include(ports(), `Metrics 8101->${picked.externalPort}/tcp`)

        // A reservation its Relay doesn't hold, one that lapsed or was
        // never made, names a port of their choosing: refused, with
        // nothing added and nothing left reserved.
        const before = ports()
        for (const lease of [
          { externalPort: 31_234, id: "f".repeat(32) },
          // One of theirs, at another port than its Relay reserved.
          {
            externalPort: 31_235,
            id: (yield* run(() =>
              runOperationPromise(
                leaseInstancePort,
                { ...instance, protocol: "tcp" },
                networker
              )
            )).id,
          },
        ]) {
          const named = yield* Effect.flip(
            run(() =>
              runOperationPromise(
                addInstancePort,
                {
                  ...at,
                  internalPort: 8_102,
                  lease,
                  name: "Chosen",
                  protocol: "tcp",
                },
                networker
              )
            )
          )
          assert.strictEqual(named._tag, "StateConflictError")
          assert.deepStrictEqual(ports(), before)
        }

        // Moving its game port to one reserved still takes choosing it.
        const another = yield* run(() =>
          runOperationPromise(
            leaseInstancePort,
            { ...instance, protocol: "tcp" },
            networker
          )
        )
        const moving = yield* Effect.flip(
          run(() =>
            runOperationPromise(
              updateInstancePort,
              {
                ...at,
                lease: { externalPort: another.externalPort, id: another.id },
                port: "primary",
              },
              networker
            )
          )
        )
        assert.strictEqual(moving._tag, "PermissionDeniedError")
        assert.include(ports(), "Default Server 25565->25565/tcp")
      })
    )

    it.effect(
      "makes its change again when a save it didn't hear back from changed the ports",
      () =>
        Effect.gen(function* () {
          yield* seed
          // A save whose answer never reached Hearth added Map, and the
          // Relay still answers reads with the ports it had.
          const had = startingPorts()
          relay.ports = [
            ...had,
            {
              externalPort: 30_100,
              id: "0000beef",
              internalPort: 8_100,
              kind: "custom",
              name: "Map",
              protocol: "tcp",
            },
          ]
          relay.stale = { container: 0, pending: null, ports: had, reads: 1 }

          yield* run(() =>
            runOperationPromise(
              updateInstancePort,
              { ...at, port: "Voice chat", protocol: "both" },
              admin
            )
          )
          assert.deepStrictEqual(ports(), [
            "Default Server 25565->25565/tcp",
            "Map 8100->30100/tcp",
            "RCON 25575->25575/tcp",
            "Voice chat 24454->24454/both",
          ])

          // Read stale every time, it gives up and saves nothing.
          const before = ports()
          relay.stale = {
            container: 0,
            pending: null,
            ports: had,
            reads: Number.POSITIVE_INFINITY,
          }
          const refused = yield* Effect.flip(
            run(() =>
              runOperationPromise(
                removeInstancePort,
                { ...at, port: "Voice chat" },
                admin
              )
            )
          )
          assert.strictEqual(refused._tag, "StateConflictError")
          assert.deepStrictEqual(ports(), before)
        })
    )

    it.effect("saves nothing for a change that leaves the port as it is", () =>
      Effect.gen(function* () {
        yield* seed

        const asked = yield* Effect.flip(
          run(() =>
            runOperationPromise(
              updateInstancePort,
              { ...at, port: "Voice chat" },
              admin
            )
          )
        )
        assert.strictEqual(asked._tag, "InvalidRequestError")

        const change = yield* run(() =>
          runOperationPromise(
            updateInstancePort,
            { ...at, internalPort: 24_454, port: "0000abcd", protocol: "udp" },
            admin
          )
        )
        assert.isFalse(change.changed)
        assert.isFalse(onServer(change).restarting)
        assert.strictEqual(change.port?.protocol, "udp")
        assert.deepStrictEqual(ports(), startingPorts().map(described).sort())
      })
    )

    it.effect(
      "keeps a game port set aside by a save it didn't hear back from",
      () =>
        Effect.gen(function* () {
          yield* seed
          // Running without its game port. A save whose answer never came
          // set 25566/tcp aside for its next restart; reads still answer
          // with the 25565/tcp it had.
          relay.desired = "running"
          relay.ports = []
          relay.pending = {
            id: "primary",
            internalPort: 25_566,
            name: "Default Server",
            protocol: "tcp",
          }
          relay.stale = {
            container: 0,
            pending: { ...relay.pending, internalPort: 25_565 },
            ports: [],
            reads: 1,
          }

          const change = yield* run(() =>
            runOperationPromise(
              updateInstancePort,
              { ...at, port: "primary", protocol: "udp" },
              admin
            )
          )
          // Both changes stand.
          assert.deepStrictEqual(relay.pending, {
            id: "primary",
            internalPort: 25_566,
            name: "Default Server",
            protocol: "udp",
          })
          assert.isTrue(change.changed)
          assert.isTrue(onServer(change).restartRequired)
          assert.isFalse(onServer(change).restarting)

          // Something else made its container again after this read, with
          // its ports as they were: setting the game port aside still
          // leaves the container alone, and doesn't restart it.
          relay.stale = { ...current(), container: -1, reads: 1 }
          relay.container = 1
          const aside = yield* run(() =>
            runOperationPromise(
              updateInstancePort,
              { ...at, internalPort: 25_567, port: "primary" },
              admin
            )
          )
          assert.strictEqual(relay.container, 1)
          assert.isTrue(aside.changed)
          assert.isFalse(onServer(aside).restarting)
          assert.strictEqual(relay.pending?.internalPort, 25_567)
        })
    )

    it.effect(
      "moves the game port's public port to the one named, though it had it when last read",
      () =>
        Effect.gen(function* () {
          yield* seed
          // A save whose answer never came moved the game port to 30500;
          // reads still answer with the 25565 it had.
          const had = startingPorts()
          relay.ports = had.map((port) =>
            port.id === "primary" ? { ...port, externalPort: 30_500 } : port
          )
          relay.stale = { container: 0, pending: null, ports: had, reads: 1 }

          // Named back to 25565, beside a new internal port.
          const change = yield* run(() =>
            runOperationPromise(
              updateInstancePort,
              {
                ...at,
                externalPort: 25_565,
                internalPort: 25_570,
                port: "primary",
              },
              admin
            )
          )
          assert.include(ports(), "Default Server 25570->25565/tcp")
          assert.isTrue(change.changed)
          assert.strictEqual(change.port?.externalPort, 25_565)
          assert.strictEqual(relay.leases.size, 0)
        })
    )

    it.effect(
      "makes a change it read as already made once a save it didn't hear back from undid it",
      () =>
        Effect.gen(function* () {
          yield* seed
          // A save whose answer never came widened Voice chat to both;
          // reads still answer with the udp it had.
          const had = startingPorts()
          relay.ports = had.map((port) =>
            port.id === "0000abcd" ? { ...port, protocol: "both" } : port
          )
          relay.stale = { container: 0, pending: null, ports: had, reads: 1 }

          // Asked for udp, which it read as udp already.
          const change = yield* run(() =>
            runOperationPromise(
              updateInstancePort,
              { ...at, port: "Voice chat", protocol: "udp" },
              admin
            )
          )
          assert.include(ports(), "Voice chat 24454->24454/udp")
          assert.isTrue(change.changed)
          assert.strictEqual(change.port?.protocol, "udp")
        })
    )
  })
})
