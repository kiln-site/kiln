import {
  brickRecipeSchema,
  MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
  relayCreateInstanceSchema,
  relayUpdateInstanceStartupSchema,
} from "@workspace/contracts"
import { totalmem } from "node:os"

import { Effect } from "effect"
import { describe, expect, it, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { RelayRefusalError } from "./effect/errors.js"
import { controlRequestLocks } from "./operation-plans.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness } from "./test/relay.js"

const newServerId = "a".repeat(12)
const deletedServerId = "b".repeat(12)
const image = "example.test/paper:latest"

const recipe = brickRecipeSchema.parse({
  format: "kiln.brick/v2",
  kind: "game-server",
  type: "minecraft",
  metadata: {
    author: "Kiln",
    id: "paper",
    name: "Paper",
    summary: "Paper test recipe",
  },
  deploy: {
    type: "image",
    image,
    runtime: "Paper",
    memory: "512M",
    pids: 128,
    volumes: ["/server"],
    ports: [{ name: "game", port: 25_565 }],
  },
  "game-server": { game: "Minecraft" },
})

describe("game server provisioning", () => {
  it("refuses limits the node can't hold before the server is prepared", async () => {
    const harness = await relayHarness()
    const prepare = (memoryBytes: number) =>
      harness.lifecycle.prepareInstance(
        newServerId,
        relayCreateInstanceSchema.parse({
          diskLimitBytes: MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
          limits: { memoryBytes },
          name: "Lobby",
          recipe: "https://bricks.test/paper.yml",
          recipeDefinition: recipe,
          start: false,
          variables: {},
        })
      )

    // Refused as the Relay refuses a request, so Hearth says why and
    // records nothing, rather than by a job that fails once it began.
    const refused = await prepare(totalmem() * 2).then(
      () => null,
      (error: unknown) => error
    )
    expect(refused).toBeInstanceOf(RelayRefusalError)
    expect((refused as RelayRefusalError).code).toBe("invalid_input")

    const prepared = await prepare(512 * 1024 ** 2)
    expect(prepared.placeholder.limits.memoryBytes).toBe(512 * 1024 ** 2)
  })

  it("keeps a game server's ports from another create while its startup change downloads", async () => {
    // Just its two ports, so another create can only take one of them.
    const harness = await relayHarness({
      KILN_RELAY_GAME_PORT_RANGE: "30000-30001",
    })
    // Without the minecraft type, every port it names is published.
    const { type: _type, ...direct } = recipe
    const twoPorts = brickRecipeSchema.parse({
      ...direct,
      deploy: {
        ...recipe.deploy,
        ports: [
          { name: "game", port: 25_565 },
          { name: "rcon", port: 25_575 },
        ],
      },
    })
    const admitted = <A>(
      operation: "instance.create" | "instance.startup.write",
      instanceId: string,
      work: () => Promise<A>
    ) =>
      Effect.runPromise(
        harness.lanes.run(
          {
            label: operation,
            locks: controlRequestLocks(
              operation,
              { instanceId },
              (reference) => reference,
              () => []
            )!,
          },
          Effect.promise(work)
        )
      )
    const create = (id: string, name: string, definition = twoPorts) =>
      admitted("instance.create", id, () =>
        harness.lifecycle.createInstanceWithId(
          id,
          relayCreateInstanceSchema.parse({
            diskLimitBytes: MINIMUM_INSTANCE_DISK_LIMIT_BYTES,
            name,
            recipe: "https://bricks.test/paper.yml",
            recipeDefinition: definition,
            start: false,
            variables: {},
          })
        )
      )
    const ports = (instance: {
      ports: ReadonlyArray<{ externalPort: number }>
    }) => instance.ports.map((port) => port.externalPort).sort((a, b) => a - b)
    expect(ports(await create(newServerId, "Lobby"))).toEqual([30_000, 30_001])

    // Its startup change moves it to an image that isn't here yet.
    const nextImage = "example.test/paper:next"
    const pull = fakeDocker.hold({ command: "pull", target: nextImage })
    const changed = admitted("instance.startup.write", newServerId, () =>
      harness.lifecycle.reconfigureInstance(
        newServerId,
        relayUpdateInstanceStartupSchema.parse({
          recipeDefinition: {
            ...twoPorts,
            deploy: { ...twoPorts.deploy, image: nextImage },
          },
          start: false,
          variables: {},
        })
      )
    )
    await pull.reached

    // Another create finds no free port rather than taking one of its.
    await expect(create(deletedServerId, "Survival", recipe)).rejects.toThrow()
    pull.release()
    expect(ports(await changed)).toEqual([30_000, 30_001])
  })
})
