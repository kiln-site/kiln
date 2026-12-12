import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { mkdir, readFile, copyFile, rename, chmod } from "node:fs/promises"
import { join } from "node:path"
import type { RelayStorageSync, RelayStorageReply } from "@workspace/contracts"
import { Effect } from "effect"
import { relayContainer } from "./backups/tar-archives.js"
import type { RelayConfig } from "./config.js"
import { createContainer } from "./docker-container-spec.js"
import { type DockerEngine, isDockerNotFound } from "./docker-engine.js"
import type { RelayStateStore } from "./effect/state.js"
import { recoverPromise, promiseEffect } from "./effect/promise.js"
import { writeFileAtomic } from "./effect/atomic-file.js"
import { helpersInDevelopment } from "./relay-executable.js"
import {
  relayOwnerLabels,
  relayOwnsLabels,
  relayResourceNames,
} from "./relay-resources.js"
import { physicalKey } from "./instance-keys.js"

type Snapshot = RelayStorageSync & { clientId: string }
const aad = Buffer.from("kiln-storage-v1")
const marker = "kiln.relay.storage-gateway"
const file = (path: string) =>
  recoverPromise(
    () => readFile(path, "utf8"),
    (e) => {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
      throw e
    }
  )
function decrypt(key: Buffer, raw: string): Snapshot[] {
  const bytes = Buffer.from(raw, "base64")
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
  cipher.setAuthTag(bytes.subarray(-16))
  cipher.setAAD(aad)
  const data = Buffer.concat([
    cipher.update(bytes.subarray(12, -16)),
    cipher.final(),
  ])
  return JSON.parse(data.toString())
}
function encrypt(key: Buffer, data: Snapshot[]) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  cipher.setAAD(aad)
  return Buffer.concat([
    nonce,
    cipher.update(JSON.stringify(data)),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64")
}

async function storageKey(config: RelayConfig, create: boolean) {
  const keyFile = join(config.dataDirectory, "storage.key")
  let hex = await file(keyFile)
  if (hex === null && create) {
    hex = randomBytes(32).toString("hex")
    await Effect.runPromise(writeFileAtomic(keyFile, hex, 0o400))
  }
  if (!hex || !/^[0-9a-f]{64}$/u.test(hex))
    throw new Error("Missing storage gateway key")
  return Buffer.from(hex, "hex")
}

// Serialized by the storage lane. Persist the new permissions before touching
// Docker, including empty snapshots, so retries cannot resurrect a grant.
export async function syncStorage(
  config: RelayConfig,
  engine: DockerEngine,
  host: string,
  clientId: string,
  input: RelayStorageSync
): Promise<RelayStorageReply> {
  const applied: RelayStorageReply = {
    status: "applied",
    revision: input.revision,
  }
  const directory = join(config.dataDirectory, "storage-gate")
  const state = join(directory, "state")
  const raw = await file(state)
  // A Hearth restored before its first grant has no revision row. Its
  // empty probe should cost nothing on Relays that never served storage.
  if (raw === null && input.revision === "0") return applied
  const key = await storageKey(config, raw === null)
  const snapshots = raw === null ? [] : decrypt(key, raw)
  const current = snapshots.find((s) => s.clientId === clientId)
  if (!current && input.revision === "0") return applied
  if (
    current &&
    (BigInt(current.revision) > BigInt(input.revision) ||
      (current.revision === input.revision &&
        JSON.stringify(current) !== JSON.stringify({ ...input, clientId })))
  ) {
    return { status: "superseded", revision: current.revision }
  }
  const next = snapshots.filter((s) => s.clientId !== clientId)
  next.push({ ...input, clientId })
  const apps = next.flatMap((s) => s.grants.map((g) => g.appId))
  if (new Set(apps).size !== apps.length)
    throw new Error("Duplicate storage grant")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!current || current.revision !== input.revision) {
    await Effect.runPromise(writeFileAtomic(state, encrypt(key, next), 0o400))
  }

  await reconcileGateway(config, engine, host, apps)
  return applied
}

// The caller holds the storage lane. Read pending removals inside it so
// another worker cannot replay a removal after a client pairs again.
export function revokeStorage(
  config: RelayConfig,
  engine: DockerEngine,
  host: () => Promise<string>,
  store: RelayStateStore["Service"]
) {
  return Effect.gen(function* () {
    const pending = yield* store.storageRevocations()
    if (!pending.length) return
    const revoked = new Set(pending.map((row) => row.clientId))
    yield* promiseEffect(async () => {
      const state = join(config.dataDirectory, "storage-gate", "state")
      const raw = await file(state)
      if (raw === null) return
      const key = await storageKey(config, false)
      const snapshots = decrypt(key, raw)
      const next = snapshots.filter((s) => !revoked.has(s.clientId))
      if (next.length !== snapshots.length)
        await Effect.runPromise(
          writeFileAtomic(state, encrypt(key, next), 0o400)
        )
      // Retry Docker even if a previous pass already saved the change.
      await reconcileGateway(
        config,
        engine,
        await host(),
        next.flatMap((s) => s.grants.map((g) => g.appId))
      )
    })
    for (const row of pending) yield* store.finishStorageRevocation(row.key)
  })
}

async function reconcileGateway(
  config: RelayConfig,
  engine: DockerEngine,
  host: string,
  apps: string[]
) {
  const directory = join(config.dataDirectory, "storage-gate")
  const names = relayResourceNames(config)
  const name = names.storageGateway
  let container = await Effect.runPromise(
    engine
      .inspectContainer<{
        Id: string
        Image: string
        Config: { Labels: Record<string, string> }
        State: { Running: boolean }
        NetworkSettings: { Networks: Record<string, unknown> }
      }>(name)
      .pipe(Effect.catchIf(isDockerNotFound, () => Effect.succeed(null)))
  )
  if (
    container &&
    (!relayOwnsLabels(config, container.Config.Labels) ||
      container.Config.Labels?.[marker] !== "true")
  )
    throw new Error("Storage gateway name is already in use")
  const image = apps.length
    ? (await relayContainer(config, engine)).Image
    : null
  if (container && container.Image !== image) {
    await Effect.runPromise(
      engine.removeContainer(container.Id, { force: true })
    )
    container = null
  }
  if (!image) return
  const development = helpersInDevelopment()
  const entrypoint = development
    ? "/run/grants/kiln-storage-gate"
    : "/usr/local/bin/kiln-storage-gate"
  if (!container) {
    if (development) {
      const binary = join(directory, "kiln-storage-gate")
      await copyFile("/opt/kiln-tools/kiln-storage-gate", binary + ".tmp")
      await chmod(binary + ".tmp", 0o500)
      await rename(binary + ".tmp", binary)
    }
    await Effect.runPromise(
      createContainer(engine, {
        name,
        image,
        entrypoint,
        command: [],
        labels: { ...relayOwnerLabels(config), [marker]: "true" },
        restart: "unless-stopped",
        capDrop: ["ALL"],
        securityOpt: ["no-new-privileges:true"],
        readOnly: true,
        healthcheck: {
          command: [entrypoint, "health"],
          intervalMs: 30000,
          startPeriodMs: 3000,
          retries: 3,
          timeoutMs: 3000,
        },
        mounts: [
          {
            type: "bind",
            readOnly: true,
            source: join(host, "storage-gate"),
            target: "/run/grants",
          },
          {
            type: "bind",
            readOnly: true,
            source: join(host, "storage.key"),
            target: "/run/key",
          },
        ],
      })
    )
  }
  if (!container?.State.Running)
    await Effect.runPromise(engine.startContainer(name))
  const attached = new Set(
    Object.keys(container?.NetworkSettings.Networks ?? {})
  )
  const wanted = new Map(
    apps.map((id) => [names.appNetwork(id), physicalKey(id)])
  )
  for (const network of attached)
    if (network !== "bridge" && !wanted.has(network))
      await Effect.runPromise(
        engine.disconnectNetwork(network, name, { force: true })
      )
  // An App being provisioned may have a reservation before its network exists.
  // Provisioning normally creates it before the pre-deploy sync. A later
  // sync (including reconnect) also picks up recreated networks.
  for (const network of await Effect.runPromise(engine.listNetworks())) {
    const app = wanted.get(network.Name)
    if (
      app &&
      !attached.has(network.Name) &&
      relayOwnsLabels(config, network.Labels) &&
      network.Labels?.["kiln.app.id"] === app
    ) {
      await Effect.runPromise(
        engine.connectNetwork(network.Name, name, { aliases: ["kilnstorage"] })
      )
    }
  }
}
