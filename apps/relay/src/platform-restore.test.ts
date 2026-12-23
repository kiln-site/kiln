import { createHmac } from "node:crypto"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"

import { Effect, Redacted } from "effect"
import { describe, expect, it } from "vite-plus/test"

import type { BackupCreateTaskInput } from "@workspace/contracts"

import { loadConfig } from "./config.js"
import { DockerEngine } from "./docker-engine.js"
import {
  loadOrCreateRelayIdentity,
  readRelayIdentityMaterial,
} from "./effect/identity.js"
import { readHostedKiln } from "./hosted-kiln.js"
import { adoptInstallationId, loadInstallationId } from "./installation.js"
import {
  addOwnerInvitation,
  followHearthAddress,
  identifyHearth,
  platformRecoveryCode,
  printPlatformHearthSettings,
  provenDatabaseContainer,
  reconcilePlatform,
  startPlatform,
} from "./platform.js"
import {
  platformBackupKey,
  savePlatformBackupKey,
} from "./platform-backup-key.js"
import { createEncryptedPlatformBackup } from "./platform-backups.js"
import { collectPlatformRecovery } from "./platform-recovery.js"
import { restorePlatform } from "./platform-restore.js"
import { platformDirectory, readPlatformState } from "./platform-state.js"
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
  const printed: Array<string> = []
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
    printed,
    restore: (
      source: string,
      code: string,
      environment: NodeJS.ProcessEnv = {}
    ) =>
      run(
        restorePlatform({
          config,
          engine,
          environment,
          print: (text) => printed.push(text),
          recoveryCode: async () => code,
          source,
          state,
        })
      ),
    // As `index.ts` does.
    start: async (environment: NodeJS.ProcessEnv = {}) => {
      const startup = await run(
        startPlatform(config, engine, {
          environment: { KILN_URL: url, ...environment },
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
async function runningKiln(environment: NodeJS.ProcessEnv = {}) {
  const kiln = await machine()
  await kiln.start(environment)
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

// A Kiln that Coolify runs, its backup, and what opens it.
async function coolifyKiln(databaseImage: string) {
  fakeDocker.reset()
  const { config, state } = await relayHarness({
    KILN_INSTALLATION_ID: "coolify-kiln",
  })
  fakeDocker.addNetwork({ name: "coolify" })
  const hearth = fakeDocker.addContainer({
    env: {
      BETTER_AUTH_SECRETS: "1:hearth-secret",
      DB_HOST: "coolify-mysql",
      DB_NAME: "default",
      KILN_URL: url,
      // Not passed on: it would add a line of its own to an environment file.
      OTEL_RESOURCE_ATTRIBUTES: "service.name=hearth\nKILN_RELAY_MODE=node",
      RESEND_API_KEY: "re_hearth",
      RESEND_FROM_EMAIL: "Kiln <kiln@example.test>",
    },
    name: "hearth-1",
    networks: ["coolify"],
    running: true,
  })
  fakeDocker.addContainer({
    env: { MYSQL_DATABASE: "default" },
    image: databaseImage,
    mounts: [
      { destination: "/var/lib/mysql", source: "mysql-data", type: "volume" },
    ],
    name: "coolify-mysql",
    networks: ["coolify"],
    running: true,
  }).sqlDump = "CREATE TABLE kept (id int);"
  await run(loadOrCreateRelayIdentity(config))
  await run(state.restoreClients([hearthClient]))
  await run(
    identifyHearth(new DockerEngine(config.dockerSocket), config, state, {
      clientId: hearthClient.id,
      containerId: hearth.id,
      installationId: "coolify-kiln",
      proof: createHmac("sha256", "1:hearth-secret")
        .update("t")
        .digest("base64url"),
      transcript: "t",
    })
  )
  const backup = join(config.dataDirectory, "coolify.kiln")
  const key = await run(platformBackupKey(config, state))
  await createEncryptedPlatformBackup(
    { ...config, platformBackupKey: key ? Redacted.make(key) : null },
    {
      backupId: "d".repeat(40),
      maxBytes: null,
      target: { id: "coolify-kiln", kind: "platform" },
    } as unknown as BackupCreateTaskInput,
    backup,
    { completed: 0, total: 0 },
    new AbortController().signal,
    await run(collectPlatformRecovery(config, state))
  )
  return {
    backup,
    code: (await run(platformRecoveryCode(config, state))).code,
    identity: await run(readRelayIdentityMaterial(config)),
  }
}

describe("restoring Kiln", () => {
  it("brings it back on a new machine as the same Kiln on the same Relay", async () => {
    const lost = await runningKiln()
    const fresh = await machine()

    await fresh.restore(lost.backup, lost.code, {
      KILN_INSTALL_METHOD: "script",
    })

    expect(fresh.imported()).toContain("CREATE TABLE kept (id int);")
    expect(await fresh.record()).toMatchObject({
      installationId: lost.record.installationId,
      // Set up here by restoring it, which Hearth isn't to report as new.
      install: { method: "script", restored: true },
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
    expect(fakeDocker.container(names.hearth)?.env).toMatchObject({
      KILN_INSTALL_METHOD: "script",
      KILN_INSTALL_RESTORED: "true",
    })
  })

  it("brings back a Kiln something else ran, from its backup and code alone", async () => {
    const lost = await coolifyKiln("mysql:8")
    const fresh = await machine()

    await fresh.restore(lost.backup, lost.code)

    expect(fresh.imported()).toContain("CREATE TABLE kept (id int);")
    expect(await fresh.record()).toMatchObject({
      database: { image: "mysql:8", name: "default" },
      installationId: "coolify-kiln",
      ownerInvitationIds: [hearthClient.invitationId],
      phase: "ready",
      secrets: { authSecrets: "1:hearth-secret" },
    })
    expect(await run(readRelayIdentityMaterial(fresh.config))).toMatchObject(
      lost.identity
    )
    // Hearth's settings, for the installer to start the Relay with.
    const lines: Array<string> = []
    const warnings: Array<string> = []
    await run(
      printPlatformHearthSettings(
        fresh.config.dataDirectory,
        (line) => lines.push(line),
        (warning) => warnings.push(warning)
      )
    )
    expect(lines).toEqual([
      "RESEND_API_KEY=re_hearth",
      "RESEND_FROM_EMAIL=Kiln <kiln@example.test>",
    ])
    expect(warnings).toEqual([
      expect.stringContaining("OTEL_RESOURCE_ATTRIBUTES"),
    ])
    await fresh.start()
    await fresh.pass()
    expect(fresh.hearthRuns()).toBe(true)
    // The same code opens what it backs up from now on.
    expect(
      (await run(platformRecoveryCode(fresh.config, fresh.state))).code
    ).toBe(lost.code)
  })

  it("starts a restored Hearth at the address it's given here, not the backup's", async () => {
    const lost = await runningKiln()
    const fresh = await machine()
    const moved = "https://moved.example.test"

    await fresh.restore(lost.backup, lost.code, { KILN_URL: moved })

    expect(await fresh.record()).toMatchObject({ hearth: { url: moved } })
    // Hearth reads its address from its settings, which the backup holds as
    // they were, so the restore puts this machine's there.
    expect(fresh.imported()).toContain(Buffer.from(moved).toString("hex"))
  })

  it("lets its Hearth's pages reach the Relay at a new address, and no other's", async () => {
    const lost = await runningKiln()
    const fresh = await machine()
    await fresh.restore(lost.backup, lost.code)
    const other = {
      ...hearthClient,
      id: "other",
      invitationId: "by-hand",
      publicKey: "other-public-key",
    }
    await run(fresh.state.restoreClients([other]))

    await fresh.start({ KILN_URL: "http://203.0.113.10:3000" })

    const origins = Object.fromEntries(
      (await run(fresh.state.listClients())).map((client) => [
        client.id,
        client.origins,
      ])
    )
    expect(origins).toEqual({
      [hearthClient.id]: ["http://203.0.113.10:3000"],
      other: [url],
    })
  })

  it("finishes when it's run again after the import fails partway", async () => {
    const lost = await runningKiln()
    const fresh = await machine()
    fakeDocker.programFailures.set("mysql", "Lost connection to MySQL server")
    await expect(fresh.restore(lost.backup, lost.code)).rejects.toThrow(
      "Lost connection"
    )
    await fresh.start()
    await fresh.pass()
    expect(fresh.hearthRuns()).toBe(false)
    // As one killed while importing leaves, secrets included.
    const restores = join(fresh.config.dataDirectory, "restores")
    await writeFile(join(restores, ".platform-left.dmp.gz"), "secrets")

    // It had stopped after the dump dropped the database.
    fakeDocker.programFailures.delete("mysql")
    fakeDocker.programFailures.set(
      "mysqldump",
      "Got error: 1049: Unknown database 'kiln' when selecting the database"
    )
    await fresh.restore(lost.backup, lost.code)

    expect(fresh.imported()).toContain("CREATE TABLE kept (id int);")
    expect(await readdir(restores)).toEqual([])
    await fresh.pass()
    expect(fresh.hearthRuns()).toBe(true)
  })

  it("writes nothing for a wrong code, and then takes the right one", async () => {
    const lost = await runningKiln()
    const fresh = await machine()

    await expect(fresh.restore(lost.backup, "kiln-rk-wrong")).rejects.toThrow(
      "doesn't open with this recovery code"
    )
    expect(await fresh.record()).toBeNull()

    await fresh.restore(lost.backup, lost.code)
    expect(await fresh.record()).toMatchObject({ phase: "ready" })
  })

  it("asks where a Kiln that listened on one address listens here", async () => {
    const lost = await runningKiln({ KILN_PLATFORM_HEARTH_BIND: "127.0.0.1" })
    const fresh = await machine()

    await expect(fresh.restore(lost.backup, lost.code)).rejects.toThrow(
      "listened only on 127.0.0.1"
    )
    expect(await fresh.record()).toBeNull()

    await fresh.restore(lost.backup, lost.code, {
      KILN_PLATFORM_HEARTH_BIND: "127.0.0.1",
    })
    expect(await fresh.record()).toMatchObject({
      hearth: { bindAddress: "127.0.0.1" },
      phase: "ready",
    })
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

  it("restores onto a Relay that was given Kiln's secrets to install it with", async () => {
    const { backup, code, kiln, record } = await runningKiln()
    // As from the Relay's image, with BETTER_AUTH_SECRETS set on it.
    const relay = fakeDocker.container(hostname())!
    relay.env.BETTER_AUTH_SECRETS = record.secrets.authSecrets
    relay.labels["io.kiln.component"] = "relay"

    await kiln.restore(backup, code)

    expect(kiln.imported()).toContain("CREATE TABLE kept (id int);")
    expect(await kiln.record()).toMatchObject({ phase: "ready" })
  })

  it("drops the schedules on the Relay, which Hearth sends again from what it has", async () => {
    const { backup, code, kiln } = await runningKiln()
    await run(
      kiln.state.schedules.apply(
        {
          actions: [
            {
              action: "stop",
              id: "a4c1e6b9-2f7d-4c0a-8e35-7b9d2c6f1e44",
              type: "power",
            },
          ],
          continueOnFailure: false,
          cron: "0 3 * * *",
          enabled: true,
          id: "14bb1e12-fab9-45f3-8f85-ae22d2f074e5",
          name: "Made since the backup",
          revision: 1,
          targets: [
            {
              id: "1".repeat(12),
              kind: "app",
              name: "Shop",
              relayId: "a".repeat(12),
            },
          ],
        },
        Date.now() + 60_000
      )
    )

    await kiln.restore(backup, code)

    expect((await run(kiln.state.schedules.overview())).deployments).toEqual([])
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

// A Relay serving a Kiln Coolify runs, as one does once Hearth pairs with it
// and proves its container, with Apps' routes of its own: what moves under
// the Relay. Its backup, and the Relay as a one-off container on its data
// volume, started with KILN_RELAY_MODE=platform.
// `configured` names its Kiln with KILN_INSTALLATION_ID, as a container may.
async function relayBesideCoolify(configured = false) {
  fakeDocker.reset()
  const relay = await relayHarness({
    KILN_RELAY_PROXY: "coolify",
    ...(configured && { KILN_INSTALLATION_ID: "coolify-kiln" }),
  })
  const { state } = relay
  const engine = new DockerEngine(relay.config.dockerSocket)
  const data = {
    destination: relay.config.dataDirectory,
    source: "kiln-relay-data",
    type: "volume" as const,
  }
  const running = fakeDocker.addContainer({
    labels: { "io.kiln.component": "relay" },
    mounts: [data],
    name: "coolify-relay",
    running: true,
  })
  fakeDocker.addNetwork({ name: "coolify" })
  const hearth = fakeDocker.addContainer({
    env: {
      BETTER_AUTH_SECRETS: "1:hearth-secret",
      DB_HOST: "coolify-mysql",
      DB_NAME: "default",
      KILN_URL: url,
      RESEND_API_KEY: "re_hearth",
    },
    name: "hearth-1",
    networks: ["coolify"],
    running: true,
  })
  const oldDatabase = fakeDocker.addContainer({
    env: { MYSQL_DATABASE: "default" },
    image: "mysql:8",
    mounts: [
      { destination: "/var/lib/mysql", source: "mysql-data", type: "volume" },
    ],
    name: "coolify-mysql",
    networks: ["coolify"],
    running: true,
  })
  oldDatabase.sqlDump = "CREATE TABLE kept (id int);"
  const identity = await run(loadOrCreateRelayIdentity(relay.config))
  if (!configured) {
    await run(adoptInstallationId(relay.config, state, "coolify-kiln"))
  }
  await run(state.restoreClients([hearthClient]))
  await run(
    identifyHearth(engine, relay.config, state, {
      clientId: hearthClient.id,
      containerId: hearth.id,
      installationId: "coolify-kiln",
      proof: createHmac("sha256", "1:hearth-secret")
        .update("t")
        .digest("base64url"),
      transcript: "t",
    })
  )
  await run(
    state.replaceInstanceRoutes("a".repeat(12), [
      {
        hostname: "shop.example.test",
        compress: true,
        httpsRedirect: true,
        id: "aaaaaaaa",
        name: "",
        path: null,
        redirect: null,
        stripPrefix: true,
        targetPort: 8_080,
        www: "none",
      },
    ])
  )
  // Coolify's proxy terminated its TLS.
  const proxy = join(relay.config.dataDirectory, "proxy.json")
  await writeFile(
    proxy,
    JSON.stringify({
      acmeEmail: "ops@example.test",
      mode: "coolify",
      traefikImage: "traefik:v3.1",
    })
  )
  const backup = join(relay.config.dataDirectory, "coolify.kiln")
  const key = (await run(platformBackupKey(relay.config, state)))!
  await createEncryptedPlatformBackup(
    { ...relay.config, platformBackupKey: Redacted.make(key) },
    {
      backupId: "d".repeat(40),
      maxBytes: null,
      target: { id: "coolify-kiln", kind: "platform" },
    } as unknown as BackupCreateTaskInput,
    backup,
    { completed: 0, total: 0 },
    new AbortController().signal,
    await run(collectPlatformRecovery(relay.config, state))
  )
  const { code } = await run(platformRecoveryCode(relay.config, state))

  // From the Relay's image, and given Kiln's secrets as a Compose service
  // is from `.env`, which makes it no Hearth.
  fakeDocker.addContainer({
    env: { BETTER_AUTH_SECRETS: "1:hearth-secret" },
    image: "ghcr.io/kiln-site/relay:latest-nightly",
    labels: { "io.kiln.component": "relay" },
    mounts: [data],
    name: "relay-once",
    running: true,
  })
  // The container the installer restores in, started as it names things.
  const started = async (namespace: string) => {
    const once = loadConfig({
      KILN_RELAY_CONTAINER: "relay-once",
      KILN_RELAY_DATA_DIR: relay.config.dataDirectory,
      KILN_RELAY_MODE: "platform",
      KILN_RELAY_RESOURCE_NAMESPACE: namespace,
      NODE_ENV: "test",
    })
    once.dockerSocket = relay.config.dockerSocket
    // As `kiln-relay platform restore` does.
    await run(loadInstallationId(once, state))
    return once
  }
  const config = await started(TEST_NAMESPACE)
  const printed: Array<string> = []
  const asked: Array<string> = []
  const restore = (into = config, move = true) =>
    run(
      restorePlatform({
        config: into,
        engine,
        environment: {},
        move,
        print: (text) => printed.push(text),
        recoveryCode: async () => {
          asked.push(code)
          return code
        },
        source: backup,
        state,
      })
    )
  return {
    asked,
    backup,
    code,
    config,
    engine,
    hearth,
    identity,
    nodeConfig: relay.config,
    oldDatabase,
    printed,
    proxy,
    record: () => run(readPlatformState(config.dataDirectory)),
    restore,
    started,
    // Stopped as the installer stops what ran Kiln before.
    stopOld: () => {
      hearth.state.running = false
      running.state.running = false
    },
    state,
  }
}

describe("moving a Kiln under the Relay that serves it", () => {
  it("makes that Relay its platform Relay, keeping what the Relay had", async () => {
    const relay = await relayBesideCoolify()
    // Paired after the backup.
    const since = {
      ...hearthClient,
      id: "since",
      invitationId: "since",
      publicKey: "since-public-key",
    }
    await run(relay.state.restoreClients([since]))
    relay.stopOld()

    await relay.restore()

    expect(relay.asked).toEqual([])
    expect(await relay.record()).toMatchObject({
      hearth: { environment: { RESEND_API_KEY: "re_hearth" }, url },
      installationId: "coolify-kiln",
      phase: "ready",
      secrets: { authSecrets: "1:hearth-secret" },
    })
    expect(fakeDocker.container(names.database)?.executedSql.at(-1)).toContain(
      "CREATE TABLE kept (id int);"
    )
    // Its identity, clients and routes, which the backup doesn't carry.
    expect(await run(readRelayIdentityMaterial(relay.config))).toMatchObject({
      id: relay.identity.id,
    })
    expect(
      (await run(relay.state.listClients())).map(({ id }) => id).sort()
    ).toEqual([hearthClient.id, since.id])
    expect(await run(relay.state.listWebRoutes())).toMatchObject([
      { hostname: "shop.example.test" },
    ])
    // It runs in the mode it was started with, with the email kept.
    expect(JSON.parse(await readFile(relay.proxy, "utf8"))).toEqual({
      acmeEmail: "ops@example.test",
      mode: "hearth",
      traefikImage: "traefik:v3.1",
    })
    // What the Relay had, for going back to it.
    expect(
      JSON.parse(await readFile(`${relay.proxy}.before-platform`, "utf8"))
    ).toMatchObject({ mode: "coolify" })
    // The old containers aren't Kiln's, and the old database is the way back.
    expect(await run(readHostedKiln(relay.state, "coolify-kiln"))).toBeNull()
    await run(loadInstallationId(relay.config, relay.state))
    expect(
      await run(provenDatabaseContainer(relay.engine, relay.config))
    ).toBeNull()
    expect(relay.oldDatabase.executedSql).toEqual([])
    expect(relay.oldDatabase.state.running).toBe(true)

    await run(
      startPlatform(relay.config, relay.engine, {
        environment: {},
        pairedClients: 2,
        saveInputs: true,
      })
    )
    await run(
      reconcilePlatform({
        attachRelay: true,
        config: relay.config,
        engine: relay.engine,
      })
    )
    expect(fakeDocker.container(names.hearth)?.state.running).toBe(true)
  })

  it("won't move it while the old Hearth or Relay still runs", async () => {
    const relay = await relayBesideCoolify()

    await expect(relay.restore()).rejects.toThrow("Hearth is running")
    // As where Coolify recreated it under another name.
    relay.hearth.state.running = false
    fakeDocker.addContainer({
      env: { BETTER_AUTH_SECRETS: "1:hearth-secret" },
      name: "hearth-2",
      running: true,
    })
    await expect(relay.restore()).rejects.toThrow(
      "Hearth is running (hearth-2)"
    )
    fakeDocker.removeContainer("hearth-2")
    await expect(relay.restore()).rejects.toThrow(
      "coolify-relay still runs on this Relay's data volume"
    )
    expect(await relay.record()).toBeNull()
    expect(fakeDocker.container(names.database)).toBeUndefined()
    expect(
      await run(readHostedKiln(relay.state, "coolify-kiln"))
    ).not.toBeNull()
  })

  it("finishes when it's run again after failing partway", async () => {
    const relay = await relayBesideCoolify()
    relay.stopOld()
    fakeDocker.programFailures.set("mysql", "Lost connection to MySQL server")
    await expect(relay.restore()).rejects.toThrow("Lost connection")

    fakeDocker.programFailures.delete("mysql")
    await relay.restore()

    // What the Relay had before the first run, for going back to it.
    expect(
      JSON.parse(await readFile(`${relay.proxy}.before-platform`, "utf8"))
    ).toMatchObject({ mode: "coolify" })

    expect(await relay.record()).toMatchObject({ phase: "ready" })
    expect(fakeDocker.container(names.database)?.executedSql.at(-1)).toContain(
      "CREATE TABLE kept (id int);"
    )
    expect(await run(relay.state.listClients())).toMatchObject([
      { id: hearthClient.id },
    ])
  })

  it("checks what it's started with again when it's run again", async () => {
    const relay = await relayBesideCoolify()
    relay.stopOld()
    fakeDocker.programFailures.set("mysql", "Lost connection to MySQL server")
    await expect(relay.restore()).rejects.toThrow("Lost connection")
    fakeDocker.programFailures.delete("mysql")

    await expect(relay.restore(await relay.started("another"))).rejects.toThrow(
      `This Relay ran with KILN_RELAY_RESOURCE_NAMESPACE=${TEST_NAMESPACE}`
    )
    expect(await relay.record()).not.toMatchObject({ phase: "ready" })
  })

  it("asks for the recovery code of a backup its own key doesn't open", async () => {
    const relay = await relayBesideCoolify()
    relay.stopOld()
    await run(
      savePlatformBackupKey(
        relay.state,
        "coolify-kiln",
        "another-key".repeat(4)
      )
    )

    await relay.restore()

    expect(relay.printed).toContain(
      "This backup was made with another recovery code"
    )
    expect(relay.asked).toHaveLength(1)
    expect(await relay.record()).toMatchObject({ phase: "ready" })
  })

  it("keeps its last client revoked, though the backup has it", async () => {
    const relay = await relayBesideCoolify()
    await run(relay.state.revokeClient(hearthClient.id, Date.now()))
    relay.stopOld()

    await relay.restore()

    expect(await run(relay.state.listClients())).toEqual([])
    expect(await relay.record()).toMatchObject({ phase: "ready" })
  })

  it("finds its Kiln though the container it ran in named it", async () => {
    const relay = await relayBesideCoolify(true)
    relay.stopOld()

    await relay.restore()

    expect(relay.asked).toEqual([])
    expect(await relay.record()).toMatchObject({
      installationId: "coolify-kiln",
      phase: "ready",
    })
  })

  it("won't move it under a Relay that names what it runs differently", async () => {
    const relay = await relayBesideCoolify()
    relay.stopOld()

    await expect(relay.restore(await relay.started("another"))).rejects.toThrow(
      `This Relay ran with KILN_RELAY_RESOURCE_NAMESPACE=${TEST_NAMESPACE}`
    )
    expect(await relay.record()).toBeNull()
    expect(
      await run(readHostedKiln(relay.state, "coolify-kiln"))
    ).not.toBeNull()
  })

  it("won't move it onto data that isn't that Relay's", async () => {
    const relay = await relayBesideCoolify()
    // As where the volume named is another one.
    const elsewhere = await machine()

    await expect(
      run(
        restorePlatform({
          config: elsewhere.config,
          engine: new DockerEngine(elsewhere.config.dockerSocket),
          environment: {},
          move: true,
          print: () => {},
          recoveryCode: async () => relay.code,
          source: relay.backup,
          state: elsewhere.state,
        })
      )
    ).rejects.toThrow("isn't of the Relay that made that backup")
    expect(await elsewhere.record()).toBeNull()
    expect(await run(elsewhere.state.listClients())).toEqual([])
  })

  it("restores beside it instead on a Relay that isn't in platform mode", async () => {
    const relay = await relayBesideCoolify()
    relay.stopOld()

    await relay.restore(relay.nodeConfig, false)

    expect(relay.oldDatabase.executedSql.at(-1)).toContain(
      "CREATE TABLE kept (id int);"
    )
    expect(await relay.record()).toBeNull()
    expect(
      await run(readHostedKiln(relay.state, "coolify-kiln"))
    ).not.toBeNull()
  })
})
