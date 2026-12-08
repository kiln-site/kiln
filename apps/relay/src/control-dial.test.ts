import { relayControlDialPath } from "@workspace/contracts"
import { Effect } from "effect"
import { expect, it } from "vite-plus/test"

import { followKilnAddress, saveControlDial } from "./control-dial.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness } from "./test/relay.js"

const was = "https://kiln.example.test"
const now = "https://moved.example.test"

const hearth = (id: string, origin: string) => ({
  actions: [],
  createdAt: 1_790_000_000_000,
  id,
  invitationId: id,
  name: id,
  origins: [origin],
  publicKey: `${id}-public-key`,
  role: "full_access" as const,
  sourceCidrs: [],
})

it("follows only the Hearth that said Kiln moved, and only from Kiln's old address", async () => {
  fakeDocker.reset()
  const { state } = await relayHarness()
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
  // One dials Kiln's address, the other an address set apart from it.
  const apart = "https://dial.example.test"
  await run(
    state.restoreClients([hearth("moving", was), hearth("another", was)])
  )
  await run(saveControlDial(state, "moving", `${was}${relayControlDialPath}`))
  await run(
    saveControlDial(state, "another", `${apart}${relayControlDialPath}`)
  )
  const clients = async () =>
    Object.fromEntries(
      await Promise.all(
        (await run(state.listClients())).map(async (client) => [
          client.id,
          {
            dial: await run(state.getMetadata(`control_dial:${client.id}`)),
            origins: client.origins,
          },
        ])
      )
    )
  const client = async (id: string) =>
    (await run(state.listClients())).find((candidate) => candidate.id === id)!

  await run(followKilnAddress(state, await client("moving"), was, now))

  // Pages at the old address still open terminals until Hearth restarts.
  expect(await clients()).toEqual({
    another: { dial: `${apart}${relayControlDialPath}`, origins: [was] },
    moving: { dial: `${now}${relayControlDialPath}`, origins: [now, was] },
  })

  // A dial address that isn't Kiln's stays when its Hearth moves.
  await run(followKilnAddress(state, await client("another"), was, now))
  expect((await clients()).another).toEqual({
    dial: `${apart}${relayControlDialPath}`,
    origins: [now, was],
  })

  // Only the last address stays beside the new one.
  const again = "https://again.example.test"
  await run(followKilnAddress(state, await client("moving"), now, again))
  expect((await clients()).moving.origins).toEqual([again, now])
})
