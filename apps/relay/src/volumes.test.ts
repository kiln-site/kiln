import { RELAY_VOLUME_REFERENCES_PENDING } from "@workspace/contracts"
import { Effect } from "effect"
import { describe, expect, it } from "vite-plus/test"

import { fakeDocker } from "./test/docker.js"
import { relayHarness, type RelayHarness } from "./test/relay.js"

const volumeId = "3f9a21c4".padEnd(40, "0")
const appId = "a".repeat(12)

function run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(effect)
}

// A Hearth paired with the Relay, as the control socket pairs one.
async function pairHearth({ state }: RelayHarness) {
  const now = Date.now()
  const role = "full_access" as const
  await run(
    state.createInvitation({
      actions: [],
      createdAt: now,
      expiresAt: now + 60_000,
      id: "invitation",
      role,
      tokenHash: "hash",
    })
  )
  await run(
    state.pairClient({
      actions: [],
      id: "hearth-a",
      invitationId: "invitation",
      name: "hearth-a",
      origins: [],
      pairedAt: now,
      publicKey: "key",
      role,
      sourceCidrs: [],
    })
  )
}

// What the configurations of its Apps name, as a Hearth says when it connects.
async function connectHearth(
  { volumes }: RelayHarness,
  volumeIds: Array<string>
) {
  volumes.clientConnected("hearth-a", "connection")
  await run(
    volumes.importAppReferences(
      "hearth-a",
      "connection",
      [{ appId, volumeIds }],
      []
    )
  )
}

describe("Relay volumes", () => {
  it("refuses to delete a volume an App's configuration names, though the App isn't deployed", async () => {
    const harness = await relayHarness()
    const { volumes } = harness
    await pairHearth(harness)
    await harness.apps.create({ id: appId, name: "Website" })
    const created = await run(volumes.create(volumeId, "media"))

    // Until the Hearth has said which configurations name which volumes,
    // none can be deleted.
    await expect(run(volumes.delete(volumeId))).rejects.toThrow(
      RELAY_VOLUME_REFERENCES_PENDING
    )
    await connectHearth(harness, [volumeId])
    await expect(run(volumes.delete(volumeId))).rejects.toThrow(
      "An App's configuration mounts this volume"
    )
    // Nor frozen for its deletion.
    await expect(run(volumes.requireDeletable(volumeId))).rejects.toThrow(
      "An App's configuration mounts this volume"
    )
    expect(fakeDocker.volumes.has(created.dockerName)).toBe(true)

    await run(volumes.writeAppReferences("hearth-a", appId, []))
    await run(volumes.delete(volumeId))

    expect(fakeDocker.volumes.has(created.dockerName)).toBe(false)
  })

  it("opens a volume only for an App that owns or uses it", async () => {
    const harness = await relayHarness()
    const { volumes } = harness
    await pairHearth(harness)
    await harness.apps.create({ id: appId, name: "Website" })
    await run(volumes.create(volumeId, "Shared data"))
    const otherVolume = "4e8b32d5".padEnd(40, "0")
    await run(volumes.create(otherVolume, "Someone else's"))
    await connectHearth(harness, [volumeId])

    await expect(
      run(volumes.appVolumeMountpoint(appId, volumeId))
    ).resolves.toEqual(expect.any(String))
    await expect(
      run(volumes.appVolumeMountpoint(appId, otherVolume))
    ).rejects.toThrow("This App doesn't use that volume")
    await expect(
      run(volumes.appVolumeMountpoint("b".repeat(12), volumeId))
    ).rejects.toThrow("This App doesn't use that volume")

    // What was known doesn't outlast the App's use of it.
    await run(volumes.writeAppReferences("hearth-a", appId, []))
    await expect(
      run(volumes.appVolumeMountpoint(appId, volumeId))
    ).rejects.toThrow("This App doesn't use that volume")
  })
})
