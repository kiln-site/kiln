import {
  brickRecipeSchema,
  MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
  relayCreateInstanceSchema,
  type RelayInstancePortAllocation,
  type RelayInstancePortProtocol,
} from "@workspace/contracts"
import { Effect, Exit } from "effect"
import { describe, expect, it, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { relayHarness } from "./test/relay.js"

const first = "a".repeat(12)
const second = "b".repeat(12)

describe("instance port lifecycle", () => {
  it("expires abandoned leases, enforces lease ownership, and lets one concurrent reservation win", async () => {
    vi.useFakeTimers({
      now: Date.parse("2026-07-30T12:00:00.000Z"),
      toFake: ["Date"],
    })
    try {
      const harness = await relayHarness({
        KILN_RELAY_GAME_PORT_RANGE: "32125-32125",
      })
      await harness.seedServer({ id: first })
      await harness.seedServer({ id: second })
      const reserve = (
        instanceId: string,
        leaseId?: string,
        externalPort?: number
      ) =>
        Effect.runPromiseExit(
          harness.lifecycle.reserveInstancePortEffect(instanceId, {
            externalPort,
            leaseId,
            protocol: "tcp",
          })
        )
      const release = (instanceId: string, leaseId: string) =>
        Effect.runPromiseExit(
          harness.lifecycle.releaseInstancePortEffect(instanceId, leaseId)
        )
      const lease = (
        exit: Exit.Exit<{ externalPort: number; id: string }, unknown>
      ) => {
        if (Exit.isFailure(exit)) throw new Error("Expected a port lease")
        return exit.value
      }
      const failureCode = (exit: Exit.Exit<unknown, { code: string }>) =>
        Exit.isFailure(exit)
          ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
              .code
          : undefined

      const abandoned = lease(await reserve(first))
      expect(abandoned.externalPort).toBe(32_125)
      // A failed renewal must not release the port it already holds. A port
      // outside the range is refused, as one whoever asked can change.
      expect(failureCode(await reserve(first, abandoned.id, 32_126))).toBe(
        "invalid_input"
      )
      expect(Exit.isFailure(await reserve(second))).toBe(true)

      vi.setSystemTime(Date.parse("2026-07-30T12:02:00.001Z"))
      const reclaimed = lease(await reserve(second))
      expect(reclaimed.externalPort).toBe(32_125)

      expect(Exit.isSuccess(await release(second, reclaimed.id))).toBe(true)
      const released = lease(await reserve(first))
      expect(released.externalPort).toBe(32_125)
      expect(failureCode(await release(second, released.id))).toBe(
        "lease_owner_mismatch"
      )
      expect(Exit.isSuccess(await release(first, released.id))).toBe(true)

      const outcomes = await Promise.all([reserve(first), reserve(second)])
      expect(outcomes.filter(Exit.isSuccess)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("never gives a stopped game server's port to another adding a protocol", async () => {
    const harness = await relayHarness({
      KILN_RELAY_GAME_PORT_RANGE: "30000-30000",
    })
    const recipe = (protocol: "tcp" | "udp") =>
      brickRecipeSchema.parse({
        format: "kiln.brick/v2",
        kind: "game-server",
        metadata: {
          author: "Kiln",
          id: `game-${protocol}`,
          name: "Game",
          summary: "Test recipe",
        },
        deploy: {
          type: "image",
          image: `example.test/game-${protocol}:latest`,
          runtime: "Game",
          memory: "512M",
          pids: 128,
          volumes: ["/server"],
          ports: [{ name: "game", port: 7777, protocol }],
        },
        "game-server": { game: "Test" },
      })
    const create = (id: string, protocol: "tcp" | "udp", start: boolean) =>
      harness.lifecycle.createInstanceWithId(
        id,
        relayCreateInstanceSchema.parse({
          diskLimitBytes: MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
          name: `Game ${protocol}`,
          recipe: `https://bricks.test/game-${protocol}.yml`,
          recipeDefinition: recipe(protocol),
          start,
          variables: {},
        })
      )
    // One running on 30000/tcp, and one stopped on 30000/udp.
    const running = await create(first, "tcp", true)
    const stopped = await create(second, "udp", false)
    expect(running.ports[0]?.externalPort).toBe(30_000)
    expect(stopped.ports[0]?.externalPort).toBe(30_000)

    const widened = (protocol: RelayInstancePortProtocol) =>
      harness.lifecycle.updateInstancePorts(
        first,
        running.ports.map((allocation) => ({
          id: allocation.id,
          internalPort: allocation.internalPort,
          name: allocation.name,
          protocol,
        })),
        []
      )
    await expect(widened("both")).rejects.toThrow(/already in use/u)
  })

  it("refuses a public port its own other port holds, in words for whoever asked", async () => {
    const harness = await relayHarness({
      KILN_RELAY_GAME_PORT_RANGE: "30000-30000",
    })
    const server = await createGame(harness)
    const allocations = async () =>
      (await harness.docker.inspectInstances())
        .find(({ id }) => id === first)
        ?.ports.map(sentBack)
    // 30000 is free on UDP beside its game port's 30000/tcp.
    await harness.lifecycle.updateInstancePorts(
      first,
      [
        ...server.ports.map(sentBack),
        { internalPort: 24_454, name: "Voice chat", protocol: "udp" },
      ],
      []
    )
    const saved = (await allocations())!
    expect(saved).toHaveLength(2)

    // Widened onto TCP, where its game port holds 30000.
    const widened = await harness.lifecycle
      .updateInstancePorts(
        first,
        saved.map((port) =>
          port.name === "Voice chat" ? { ...port, protocol: "both" } : port
        ),
        []
      )
      .catch((error: unknown) => error)
    expect(widened).toMatchObject({
      _tag: "RelayRefusalError",
      code: "invalid_input",
      message: "Public port 30000/tcp is already in use",
    })
    expect(await allocations()).toEqual(saved)
  })
})

// A running game server, its one port 7777/tcp.
const createGame = (harness: Awaited<ReturnType<typeof relayHarness>>) =>
  harness.lifecycle.createInstanceWithId(
    first,
    relayCreateInstanceSchema.parse({
      diskLimitBytes: MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
      name: "Game",
      recipe: "https://bricks.test/game.yml",
      recipeDefinition: gameRecipe,
      start: true,
      variables: {},
    })
  )

const gameRecipe = brickRecipeSchema.parse({
  format: "kiln.brick/v2",
  kind: "game-server",
  metadata: {
    author: "Kiln",
    id: "game",
    name: "Game",
    summary: "Test recipe",
  },
  deploy: {
    type: "image",
    image: "example.test/game:latest",
    runtime: "Game",
    memory: "512M",
    pids: 128,
    volumes: ["/server"],
    ports: [{ name: "game", port: 7777, protocol: "tcp" }],
  },
  "game-server": { game: "Test" },
})

// A port as a save sends it back, and as it says what it was derived from.
const sentBack = ({
  id,
  internalPort,
  name,
  protocol,
}: RelayInstancePortAllocation) => ({ id, internalPort, name, protocol })
