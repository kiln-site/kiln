import { RELAY_VOLUME_REFERENCES_PENDING } from "@workspace/contracts"
import { Effect } from "effect"
import { describe, expect, it } from "vite-plus/test"

import { DockerEngine } from "./docker-engine.js"
import { fakeDocker } from "./test/docker.js"
import {
  relayHarness,
  TEST_NAMESPACE,
  type RelayHarness,
} from "./test/relay.js"
import { RelayVolumes } from "./volumes.js"

const volumeId = "3f9a21c4".padEnd(40, "0")
const appId = "a".repeat(12)

async function relayVolumes(harness?: RelayHarness) {
  const relay = harness ?? (await relayHarness())
  return new RelayVolumes(
    relay.config,
    new DockerEngine(relay.config.dockerSocket),
    relay.state,
    () => relay.lifecycle.hostDataDirectory()
  )
}

function run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(effect)
}

// A Hearth's control connection, as the control socket reports one; each
// call is a new connection.
function connect(volumes: RelayVolumes, clientId: string): string {
  const connectionId = `${clientId}-${Math.random().toString(16).slice(2)}`
  volumes.clientConnected(clientId, connectionId)
  return connectionId
}

// A Hearth paired with the Relay, as the control socket pairs one.
async function pairHearth(
  harness: RelayHarness,
  id: string,
  role: "full_access" | "read_only" = "full_access"
) {
  const now = Date.now()
  await run(
    harness.state.createInvitation({
      actions: [],
      createdAt: now,
      expiresAt: now + 60_000,
      id: `invitation-${id}`,
      role,
      tokenHash: `hash-${id}`,
    })
  )
  await run(
    harness.state.pairClient({
      actions: [],
      id,
      invitationId: `invitation-${id}`,
      name: id,
      origins: [],
      pairedAt: now,
      publicKey: `key-${id}`,
      role,
      sourceCidrs: [],
    })
  )
}

async function listed(volumes: RelayVolumes) {
  return (await run(volumes.list())).volumes
}

describe("Relay volumes", () => {
  it("scopes shared mounts, missing references and saved volumes to the App being read", async () => {
    const harness = await relayHarness()
    const volumes = await relayVolumes(harness)
    const other = "b".repeat(12)
    const missing = "c".repeat(40)
    const saved = "d".repeat(40)
    const unrelated = "e".repeat(40)
    await pairHearth(harness, "hearth-a")
    await harness.apps.create({ id: appId, name: "Website" })
    await harness.apps.create({ id: other, name: "Worker" })
    const shared = await run(volumes.create(volumeId, "Shared"))
    await run(volumes.create(saved, "Saved"))
    await run(volumes.create(unrelated, "Other"))
    for (const id of [appId, other]) {
      fakeDocker.addContainer({
        name: id,
        labels: {
          "kiln.app.id": id,
          "kiln.relay.owned": "true",
          "kiln.relay.owner": TEST_NAMESPACE,
          "kiln.resource.kind": "app",
        },
        mounts: [
          { destination: "/data", source: shared.dockerName, type: "volume" },
          { destination: "/temp", source: id.padEnd(64, "0"), type: "volume" },
        ],
      })
    }
    await run(
      volumes.importAppReferences(
        "hearth-a",
        connect(volumes, "hearth-a"),
        [
          { appId, volumeIds: [missing] },
          { appId: other, volumeIds: [unrelated, missing] },
        ],
        []
      )
    )
    await run(volumes.rename(saved, "Unpublished"))
    expect((await run(volumes.names(saved))).volumes).toEqual([
      {
        id: saved,
        name: "Unpublished",
        dockerName: volumes.dockerName(saved, "Saved"),
      },
    ])
    const app = await run(volumes.list({ view: "app", appId }))
    expect(app.volumes.map((v) => v.id)).toEqual([volumeId])
    expect(app.volumes[0]?.mounts.map((m) => m.resourceId)).toEqual([appId])
    expect(app.missing).toEqual([{ appId, volumeId: missing }])
    expect(app.uncovered.map((m) => m.appId)).toEqual([appId])
    const preview = await run(
      volumes.list({ view: "app-backups", appId, configured: [saved] })
    )
    expect(preview.volumes.flatMap((v) => (v.id ? [v.id] : [])).sort()).toEqual(
      [volumeId, saved]
    )
    const all = await run(volumes.list())
    expect(all.uncovered.map((m) => m.appId).sort()).toEqual([appId, other])
    expect(all.volumes.find((v) => v.id === volumeId)?.mounts).toHaveLength(2)
    const table = await run(volumes.list({ view: "table" }))
    expect(table.missing).toEqual([
      { appId, volumeId: missing },
      { appId: other, volumeId: missing },
    ])
    expect(table.volumes.flatMap((v) => (v.id ? [v.id] : [])).sort()).toEqual([
      volumeId,
      saved,
      unrelated,
    ])
  })

  it("makes a Docker volume named after its ID and name, labeled as the Relay's", async () => {
    const volumes = await relayVolumes()

    await run(volumes.create(volumeId, "Postgres Data!"))

    const dockerName = `${TEST_NAMESPACE}-kiln-3f9a21c4-postgres-data`
    expect(fakeDocker.volumes.get(dockerName)?.labels).toEqual({
      "kiln.relay.owned": "true",
      "kiln.relay.owner": TEST_NAMESPACE,
      "kiln.resource.kind": "volume",
      "kiln.volume.id": volumeId,
      "kiln.volume.name": "Postgres Data!",
    })
    expect(await listed(volumes)).toEqual([
      expect.objectContaining({
        dockerName,
        id: volumeId,
        kind: "kiln",
        mountpoint: `/var/lib/docker/volumes/${dockerName}/_data`,
        mounts: [],
        name: "Postgres Data!",
      }),
    ])
  })

  it("refuses to delete a volume a container mounts, then deletes it once none does", async () => {
    const volumes = await relayVolumes()
    const created = await run(volumes.create(volumeId, "data"))
    const container = fakeDocker.addContainer({
      mounts: [
        { destination: "/data", source: created.dockerName, type: "volume" },
      ],
      name: "worker",
    })

    await expect(run(volumes.delete(volumeId))).rejects.toThrow(
      "worker mounts this volume"
    )
    expect(fakeDocker.volumes.has(created.dockerName)).toBe(true)

    fakeDocker.containers.delete(container.id)
    await run(volumes.delete(volumeId))

    expect(fakeDocker.volumes.has(created.dockerName)).toBe(false)
    expect(await listed(volumes)).toEqual([])
  })

  it("refuses to delete a volume an App's configuration names, though the App isn't deployed", async () => {
    const harness = await relayHarness()
    const volumes = await relayVolumes(harness)
    await pairHearth(harness, "hearth-a")
    await harness.apps.create({ id: appId, name: "Website" })
    const created = await run(volumes.create(volumeId, "media"))

    // Until the Hearth has said which configurations name which volumes,
    // none can be deleted.
    await expect(run(volumes.delete(volumeId))).rejects.toThrow(
      RELAY_VOLUME_REFERENCES_PENDING
    )
    await run(
      volumes.importAppReferences(
        "hearth-a",
        connect(volumes, "hearth-a"),
        [{ appId, volumeIds: [volumeId] }],
        []
      )
    )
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
    const volumes = await relayVolumes(harness)
    await pairHearth(harness, "hearth-a")
    await harness.apps.create({ id: appId, name: "Website" })
    await run(volumes.create(volumeId, "Shared data"))
    const otherVolume = "4e8b32d5".padEnd(40, "0")
    await run(volumes.create(otherVolume, "Someone else's"))
    await run(
      volumes.importAppReferences(
        "hearth-a",
        connect(volumes, "hearth-a"),
        [{ appId, volumeIds: [volumeId] }],
        []
      )
    )

    await expect(
      run(volumes.appVolumeMountpoint(appId, volumeId))
    ).resolves.toEqual(expect.any(String))
    await expect(
      run(volumes.appVolumeMountpoint(appId, otherVolume))
    ).rejects.toThrow("This App doesn't use that volume")
    await expect(
      run(volumes.appVolumeMountpoint("b".repeat(12), volumeId))
    ).rejects.toThrow("This App doesn't use that volume")

    // What was known doesn't outlast the App's use of it, even when a read
    // begun before the change finishes after it.
    await run(volumes.writeAppReferences("hearth-a", appId, [volumeId]))
    const reading = run(volumes.appVolumeMountpoint(appId, volumeId))
    await run(volumes.writeAppReferences("hearth-a", appId, []))
    // Which way it goes depends on timing; what it leaves behind doesn't.
    await reading.catch(() => null)
    await expect(
      run(volumes.appVolumeMountpoint(appId, volumeId))
    ).rejects.toThrow("This App doesn't use that volume")
  })
})
