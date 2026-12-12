import { readFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"
import { relayStorageSyncSchema } from "@workspace/contracts"
import { Effect } from "effect"
import { expect, it, vi } from "vite-plus/test"
vi.mock("./command.js", () => import("./test/docker.js"))
import { DockerEngine } from "./docker-engine.js"
import { relayResourceNames, relayOwnerLabels } from "./relay-resources.js"
import { revokeStorage, syncStorage } from "./storage-gateway.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness } from "./test/relay.js"

async function fixture() {
  const { config, state } = await relayHarness()
  const names = relayResourceNames(config)
  const appId = "a".repeat(12),
    id = "d".repeat(12)
  fakeDocker.addContainer({
    image: "kiln/relay:test",
    name: config.selfContainer ?? hostname(),
    running: true,
  })
  for (const app of [appId, id])
    fakeDocker.addNetwork({
      name: names.appNetwork(app),
      labels: { ...relayOwnerLabels(config), "kiln.app.id": app },
    })
  const payload = relayStorageSyncSchema.parse({
    revision: "1",
    destinations: [
      {
        id,
        kind: "s3",
        endpoint: "https://example.org",
        bucket: "shared",
        region: "us-east-1",
        accessKeyId: "provider-id",
        secretAccessKey: "provider-secret",
      },
    ],
    grants: [
      {
        appId,
        destinationId: id,
        secret: "d".repeat(64),
        path: "logs/loki",
        readOnly: false,
      },
    ],
  })
  const sync = (input: typeof payload, clientId = "hearth") =>
    syncStorage(
      config,
      new DockerEngine(config.dockerSocket),
      config.dataDirectory,
      clientId,
      input
    )
  return { config, state, names, appId, id, sync, payload }
}

it("keeps the provider out of Docker, joins only assigned networks and remembers revocation across restarts", async () => {
  const { config, names, appId, id, sync, payload } = await fixture()
  await sync(payload)
  await sync(payload)
  const gateway = fakeDocker.container(names.storageGateway)
  expect(gateway?.state.running).toBe(true)
  expect(gateway?.networks.get(names.appNetwork(appId))?.aliases).toContain(
    "kilnstorage"
  )
  expect(gateway?.networks.has(names.appNetwork(id))).toBe(false)
  expect(JSON.stringify(gateway)).not.toContain("provider-secret")
  const bytes = Buffer.from(
    await readFile(join(config.dataDirectory, "storage-gate", "state"), "utf8"),
    "base64"
  )
  expect(bytes.includes("provider-secret")).toBe(false)
  await sync({ revision: "2", grants: [], destinations: [] })
  for (const revision of ["0", "1", "2"]) {
    const answer = await sync(
      revision === "0"
        ? { revision, grants: [], destinations: [] }
        : { ...payload, revision }
    )
    expect(answer).toEqual({ revision: "2", status: "superseded" })
  }
  expect(fakeDocker.container(names.storageGateway)).toBeUndefined()
})

it("retries a revoked link's cleanup without losing another Hearth's grants", async () => {
  const { config, state, names, appId, id, sync, payload } = await fixture()
  const engine = new DockerEngine(config.dockerSocket)
  const now = Date.now()
  await Effect.runPromise(
    state.createInvitation({
      actions: ["*"],
      createdAt: now,
      expiresAt: now + 60000,
      id: "invitation",
      role: "full_access",
      tokenHash: "hash",
    })
  )
  await Effect.runPromise(
    state.pairClient({
      actions: ["*"],
      id: "hearth",
      invitationId: "invitation",
      name: "First",
      origins: [],
      pairedAt: now + 1,
      publicKey: "public-key",
      role: "full_access",
      sourceCidrs: [],
    })
  )
  await sync(payload)
  const other = {
    ...payload,
    grants: payload.grants.map((g) => ({
      ...g,
      appId: id,
      path: "logs/tempo",
    })),
  }
  await sync(other, "second")
  await Effect.runPromise(state.revokeClient("hearth", now + 2))
  // Simulate losing Docker after the snapshot was saved, before detach.
  const drain = () =>
    Effect.runPromise(
      revokeStorage(
        config,
        engine,
        () => Promise.resolve(config.dataDirectory),
        state
      )
    )
  fakeDocker.failNext({ command: "network disconnect" }, "offline")
  await expect(drain()).rejects.toThrow("offline")
  await drain()
  const gateway = fakeDocker.container(names.storageGateway)
  expect(gateway?.networks.has(names.appNetwork(appId))).toBe(false)
  expect(gateway?.networks.has(names.appNetwork(id))).toBe(true)
  await expect(sync(other, "replacement")).rejects.toThrow(
    "Duplicate storage grant"
  )
  await sync(payload, "replacement")
  await drain()
  expect(
    fakeDocker
      .container(names.storageGateway)
      ?.networks.has(names.appNetwork(appId))
  ).toBe(true)
})
