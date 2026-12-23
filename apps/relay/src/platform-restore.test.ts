import { createCipheriv, createHmac, scryptSync } from "node:crypto"
import { readdir, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"

import { Effect, Redacted } from "effect"
import { describe, expect, it, vi } from "vite-plus/test"

import type { BackupCreateTaskInput } from "@workspace/contracts"

vi.mock("./command.js", () => import("./test/docker.js"))

import { DockerEngine } from "./docker-engine.js"
import { RelayStateError } from "./effect/errors.js"
import {
  loadOrCreateRelayIdentity,
  readRelayIdentityMaterial,
} from "./effect/identity.js"
import {
  ensurePlatformBackupKey,
  platformBackupKey,
} from "./platform-backup-key.js"
import {
  createEncryptedPlatformBackup,
  inspectEncryptedPlatformBackup,
  type PlatformBackupManifest,
  restoreEncryptedPlatformBackup,
} from "./platform-backups.js"
import { collectPlatformRecovery } from "./platform-recovery.js"
import { restoreForHearth, restorePlatform } from "./platform-restore.js"
import { platformDirectory, readPlatformState } from "./platform-state.js"
import {
  addOwnerInvitation,
  followHearthAddress,
  identifyHearth,
  platformRecoveryCode,
  reconcilePlatform,
  startPlatform,
} from "./platform.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness, TEST_NAMESPACE } from "./test/relay.js"

const url = "https://kiln.example.test"
const names = {
  database: `${TEST_NAMESPACE}-kiln-hearth-mysql`,
  hearth: `${TEST_NAMESPACE}-kiln-hearth`,
}

function run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(effect)
}

// A machine of its own, whose Relay starts with KILN_RELAY_MODE=platform.
async function machine() {
  fakeDocker.reset()
  const harness = await relayHarness({
    KILN_RELAY_CONTAINER: hostname(),
    KILN_RELAY_MODE: "platform",
  })
  fakeDocker.addContainer({
    image: "ghcr.io/kiln-site/relay:latest-nightly",
    name: hostname(),
    running: true,
  })
  const { config, state } = harness
  const engine = new DockerEngine(config.dockerSocket)
  // As telemetry does, whatever the Relay is started to do.
  await run(loadOrCreateRelayIdentity(config))
  return {
    backup: async (file: string) => {
      const installed = await run(readPlatformState(config.dataDirectory))
      const path = join(config.dataDirectory, file)
      await createEncryptedPlatformBackup(
        config,
        {
          backupId: "d".repeat(40),
          maxBytes: null,
          target: { id: installed!.installationId, kind: "platform" },
        } as unknown as BackupCreateTaskInput,
        path,
        { completed: 0, total: 0 },
        new AbortController().signal,
        await run(collectPlatformRecovery(config, state))
      )
      return path
    },
    config,
    // What its database was given last.
    imported: () => fakeDocker.container(names.database)?.executedSql.at(-1),
    hearthRuns: () =>
      fakeDocker.container(names.hearth)?.state.running ?? false,
    pass: () => run(reconcilePlatform({ attachRelay: true, config, engine })),
    record: () => run(readPlatformState(config.dataDirectory)),
    restore: (source: string, code: string) =>
      run(
        restorePlatform({
          config,
          engine,
          environment: {},
          print: () => {},
          recoveryCode: async () => code,
          source,
          state,
        })
      ),
    // As `index.ts` does.
    start: async () => {
      const startup = await run(
        startPlatform(config, engine, {
          environment: { KILN_URL: url },
          pairedClients: 0,
          saveInputs: true,
        })
      )
      await run(followHearthAddress(startup.state!, state))
    },
    state,
  }
}

const hearthClient = {
  actions: [],
  createdAt: 1_790_000_000_000,
  id: "hearth-client",
  invitationId: "bootstrap",
  name: "Hearth",
  origins: [url],
  publicKey: "hearth-public-key",
  role: "full_access" as const,
  sourceCidrs: [],
}

// A Kiln that's running, its backup, and what opens it.
async function runningKiln() {
  const kiln = await machine()
  await kiln.start()
  await kiln.pass()
  const identity = await run(loadOrCreateRelayIdentity(kiln.config))
  await run(
    addOwnerInvitation(kiln.config.dataDirectory, hearthClient.invitationId)
  )
  await run(kiln.state.restoreClients([hearthClient]))
  fakeDocker.container(names.database)!.sqlDump = "CREATE TABLE kept (id int);"
  const backup = await kiln.backup("kiln.kiln")
  const { code } = await run(platformRecoveryCode(kiln.config, kiln.state))
  return { backup, code, identity, kiln, record: (await kiln.record())! }
}

describe("restoring Kiln", () => {
  it("brings it back on a new machine as the same Kiln on the same Relay", async () => {
    const lost = await runningKiln()
    const fresh = await machine()

    await fresh.restore(lost.backup, lost.code)

    expect(fresh.imported()).toContain("CREATE TABLE kept (id int);")
    expect(await fresh.record()).toMatchObject({
      installationId: lost.record.installationId,
      ownerInvitationIds: lost.record.ownerInvitationIds,
      phase: "ready",
      secrets: lost.record.secrets,
    })
    expect(await run(readRelayIdentityMaterial(fresh.config))).toMatchObject({
      id: lost.identity.id,
      privateKeyPem: lost.identity.privateKeyPem,
    })
    expect(await run(fresh.state.listClients())).toMatchObject([
      { id: hearthClient.id, publicKey: hearthClient.publicKey },
    ])

    await fresh.start()
    await fresh.pass()
    expect(fresh.hearthRuns()).toBe(true)
  })

  it("leaves another Relay, or another Kiln, on the machine as it is", async () => {
    const lost = await runningKiln()
    const relay = await machine()
    const identity = await run(loadOrCreateRelayIdentity(relay.config))
    await run(
      relay.state.restoreClients([{ ...hearthClient, id: "other-hearth" }])
    )

    await expect(relay.restore(lost.backup, lost.code)).rejects.toThrow(
      "already has another Relay"
    )
    expect(await run(readRelayIdentityMaterial(relay.config))).toMatchObject({
      id: identity.id,
    })

    const other = await runningKiln()
    await expect(other.kiln.restore(lost.backup, lost.code)).rejects.toThrow(
      "doesn't open with this Kiln's key"
    )
    expect(other.kiln.hearthRuns()).toBe(true)
  })

  it("saves what's there before replacing it, which undoes the restore", async () => {
    const { backup, code, kiln } = await runningKiln()
    const database = fakeDocker.container(names.database)!
    database.sqlDump = "CREATE TABLE made_since (id int);"

    await kiln.restore(backup, code)
    expect(kiln.imported()).toContain("CREATE TABLE kept (id int);")

    const directory = platformDirectory(kiln.config.dataDirectory)
    const [saved] = (await readdir(directory)).filter((file) =>
      file.startsWith("before-restore-")
    )
    await kiln.restore(join(directory, saved!), code)
    expect(kiln.imported()).toContain("CREATE TABLE made_since (id int);")
    await kiln.pass()
    expect(kiln.hearthRuns()).toBe(true)
  })

  it("restores nothing when what's there can't be saved first", async () => {
    const { backup, code, kiln } = await runningKiln()
    const database = fakeDocker.container(names.database)!
    fakeDocker.programFailures.set(
      "mysqldump",
      "Table './kiln/kiln_user' is marked as crashed"
    )
    const before = database.executedSql.length

    await expect(kiln.restore(backup, code)).rejects.toThrow(
      "so nothing was restored"
    )
    expect(database.executedSql.length).toBe(before)
  })
})

const recoveryKey = "test-recovery-key-with-at-least-32-bytes"

const manifest: PlatformBackupManifest = {
  compression: "gzip",
  createdAt: "2026-08-10T12:00:00.000Z",
  databaseEngine: "mysql",
  encryption: "aes-256-gcm+scrypt",
  formatVersion: 1,
  installationId: "kiln-test",
  payload: "hearth.dmp",
}

// A valid encrypted platform backup of `dump`.
function platformBundle(
  dump: string,
  overrides: Partial<PlatformBackupManifest> = {}
): Buffer {
  const manifestBytes = Buffer.from(
    JSON.stringify({ ...manifest, ...overrides }),
    "utf8"
  )
  const salt = Buffer.from("00112233445566778899aabbccddeeff", "hex")
  const initializationVector = Buffer.from("00112233445566778899aabb", "hex")
  // The bundle format pins scrypt with Node's default cost parameters.
  const key = scryptSync(recoveryKey, salt, 32)
  const cipher = createCipheriv("aes-256-gcm", key, initializationVector)
  cipher.setAAD(manifestBytes)
  const ciphertext = Buffer.concat([
    cipher.update(gzipSync(dump)),
    cipher.final(),
  ])
  const header = Buffer.alloc(64)
  header.write("KILNPLATFORM0001", "ascii")
  header.writeUInt32BE(manifestBytes.byteLength, 60)
  salt.copy(header, 16)
  initializationVector.copy(header, 32)
  cipher.getAuthTag().copy(header, 44)
  return Buffer.concat([header, manifestBytes, ciphertext])
}

// Hearth and its MySQL as Coolify deploys them, without Kiln's labels, once
// Hearth has proven its container to the Relay.
async function coolifyKiln() {
  const { config, state } = await relayHarness({
    KILN_INSTALLATION_ID: "kiln-test",
    KILN_PLATFORM_BACKUP_KEY: recoveryKey,
  })
  fakeDocker.addNetwork({ name: "coolify" })
  const hearth = fakeDocker.addContainer({
    env: {
      BETTER_AUTH_SECRETS: "1:hearth-secret",
      DB_HOST: "coolify-mysql",
      DB_NAME: "hearth",
      KILN_URL: url,
    },
    labels: { "coolify.managed": "true" },
    name: "hearth-1",
    networks: ["coolify"],
    running: true,
  })
  const mysql = (source: string) =>
    fakeDocker.addContainer({
      env: { MYSQL_DATABASE: "hearth" },
      image: "mysql:8",
      labels: { "coolify.managed": "true" },
      mounts: [{ destination: "/var/lib/mysql", source, type: "volume" }],
      name: "coolify-mysql",
      networks: ["coolify"],
      running: true,
    })
  const database = mysql("mysql-data")
  const engine = new DockerEngine(config.dockerSocket)
  await run(loadOrCreateRelayIdentity(config))
  expect(
    await run(
      identifyHearth(engine, config, state, {
        clientId: "hearth-client",
        containerId: hearth.id,
        installationId: "kiln-test",
        proof: createHmac("sha256", "1:hearth-secret")
          .update("t")
          .digest("base64url"),
        transcript: "t",
      })
    )
  ).toBe(true)
  return { config, database, engine, hearth, mysql, state }
}

describe("a Kiln platform backup", () => {
  it("opens as installations made it before, and not once changed", async () => {
    const { config } = await relayHarness()
    const path = join(config.dataDirectory, "platform.kiln")
    const contents = platformBundle("SELECT 1;")
    await writeFile(path, contents)
    expect(await inspectEncryptedPlatformBackup(recoveryKey, path)).toEqual(
      manifest
    )

    contents[contents.byteLength - 1] ^= 1
    await writeFile(path, contents)
    await expect(
      inspectEncryptedPlatformBackup(recoveryKey, path)
    ).rejects.toThrow(/authenticate|authentication|state/iu)
  })

  it("restores into no database but the one it's of", async () => {
    const kiln = await coolifyKiln()
    kiln.hearth.state.running = false
    const source = join(kiln.config.dataDirectory, "platform.kiln")
    const restore = async (databaseName: string) => {
      await writeFile(
        source,
        platformBundle("CREATE TABLE restored (id int);", { databaseName })
      )
      return restoreEncryptedPlatformBackup(kiln.config, source, "kiln-test")
    }
    await expect(restore("another")).rejects.toThrow(
      "holds the database another"
    )
    expect(kiln.database.executedSql).toEqual([])

    // A container under its name that keeps other data where Hearth's was.
    fakeDocker.removeContainer("coolify-mysql")
    const impostor = kiln.mysql("another-data")
    await expect(restore("hearth")).rejects.toThrow("was not found")
    expect(impostor.executedSql).toEqual([])
  })

  it("puts back what was there when a restore fails after replacing it", async () => {
    const kiln = await coolifyKiln()
    const { config, engine, state } = kiln
    kiln.database.sqlDump = "CREATE TABLE before (id int);"
    const source = join(config.dataDirectory, "platform.kiln")
    await writeFile(
      source,
      platformBundle("CREATE TABLE restored (id int);", {
        databaseName: "hearth",
      })
    )
    // Once it's imported, the first time.
    let failed = false
    const forget: typeof state.schedules.forget = () => {
      if (failed) return state.schedules.forget()
      failed = true
      return Effect.fail(
        new RelayStateError({
          cause: new Error("disk I/O error"),
          operation: "schedules.forget",
        })
      )
    }

    await run(
      restoreForHearth(
        {
          config,
          engine,
          source,
          state: { ...state, schedules: { ...state.schedules, forget } },
        },
        manifest.createdAt
      )
    )

    expect(kiln.database.executedSql.at(-1)).toContain("CREATE TABLE before")
    expect(fakeDocker.container("hearth-1")?.state.running).toBe(true)
  })

  // Another key would leave earlier backups, and the recovery code people
  // saved, opening nothing.
  it("keeps the key it's encrypted with, whatever the environment says later", async () => {
    const { config, state } = await relayHarness({
      KILN_INSTALLATION_ID: "kiln-test",
    })
    await run(ensurePlatformBackupKey(config, state))
    const key = await run(platformBackupKey(config, state))
    expect(key?.length).toBeGreaterThanOrEqual(32)

    await run(
      ensurePlatformBackupKey(
        { ...config, platformBackupKey: Redacted.make("b".repeat(40)) },
        state
      )
    )
    expect(await run(platformBackupKey(config, state))).toBe(key)
  })
})
