import { createHmac } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"

import { Effect } from "effect"
import { describe, expect, it } from "vite-plus/test"

import { DockerEngine } from "./docker-engine.js"
import { loadInstallationId } from "./installation.js"
import {
  addOwnerInvitation,
  isPlatformOwner,
  platformTargetContainer,
  identifyHearth,
  mayReadRecoveryCode,
  platformRecoveryCode,
  platformStatus,
  platformUpdateEnvironment,
  reconcilePlatform,
  runPlatformCli,
  startPlatform,
} from "./platform.js"
import { setPlatformSetting } from "./platform-settings.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness, TEST_NAMESPACE } from "./test/relay.js"

const url = "https://kiln.example.test"
const names = {
  cache: `${TEST_NAMESPACE}-kiln-hearth-cache`,
  database: `${TEST_NAMESPACE}-kiln-hearth-mysql`,
  hearth: `${TEST_NAMESPACE}-kiln-hearth`,
  network: `${TEST_NAMESPACE}-kiln-platform`,
  volume: `${TEST_NAMESPACE}-kiln-hearth-mysql`,
}

function run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(effect)
}

// A Relay started with KILN_RELAY_MODE=platform, in its own container.
async function platformRelay(environment: Record<string, string> = {}) {
  // Tests don't run in the Relay's container, so they name it.
  const harness = await relayHarness({
    KILN_RELAY_CONTAINER: hostname(),
    KILN_RELAY_MODE: "platform",
  })
  fakeDocker.addContainer({
    image: "ghcr.io/kiln-site/relay:latest-nightly",
    name: hostname(),
    running: true,
  })
  const engine = new DockerEngine(harness.config.dockerSocket)
  const context = { attachRelay: true, config: harness.config, engine }
  return {
    config: harness.config,
    context,
    harness,
    /** Starts the Relay, as `index.ts` does before it pairs. */
    start: (
      input: {
        environment?: Record<string, string>
        pairedClients?: number
      } = {}
    ) =>
      run(
        startPlatform(harness.config, engine, {
          environment: { KILN_URL: url, ...environment, ...input.environment },
          pairedClients: input.pairedClients ?? 0,
          saveInputs: true,
        })
      ),
    pass: () => run(reconcilePlatform(context)),
    /** `kiln-relay platform set`. */
    set: (...args: Array<string>) =>
      run(setPlatformSetting(args, context, () => undefined)),
    cli: async (...args: Array<string>) => {
      const printed: Array<string> = []
      await run(
        runPlatformCli(["platform", ...args], context, (text) =>
          printed.push(text)
        )
      )
      return printed.join("\n")
    },
  }
}

describe("platform mode", () => {
  it("never starts an empty database in place of one whose volume was lost", async () => {
    const relay = await platformRelay()
    const { state } = await relay.start()
    await relay.pass()
    fakeDocker.removeContainer(names.database)
    fakeDocker.volumes.delete(names.volume)

    const result = await relay.pass()

    expect(result.blocked).toBe(true)
    expect(result.issue).toContain("volume")
    expect(fakeDocker.volumes.has(names.volume)).toBe(false)
    expect(fakeDocker.container(names.database)).toBeUndefined()
    const status = await run(
      platformStatus(
        { ...relay.context, blocked: result.blocked, issue: result.issue },
        null,
        null
      )
    )
    expect(status.phase).toBe("blocked")

    // An operator confirms: the database starts empty and Hearth waits,
    // stopped, for a platform backup to be restored into it.
    await expect(relay.cli("recover", "--confirm", "wrong")).rejects.toThrow(
      "--confirm"
    )
    await relay.cli("recover", "--confirm", state?.installationId ?? "")
    expect(fakeDocker.volumes.has(names.volume)).toBe(true)
    expect(fakeDocker.container(names.database)?.state.running).toBe(true)
    expect(fakeDocker.container(names.hearth)?.state.running).toBe(false)
    await relay.pass()
    expect(fakeDocker.container(names.hearth)?.state.running).toBe(false)

    await relay.cli("start-hearth")
    expect(fakeDocker.container(names.hearth)?.state.running).toBe(true)
  })

  it("changes a setting from the command line only as the Settings page would", async () => {
    const relay = await platformRelay()
    await relay.start()
    await relay.pass()
    const database = fakeDocker.container(names.database)!
    const hearth = fakeDocker.container(names.hearth)!
    const starts = hearth.starts

    // Not one of Kiln's settings, a value one can't hold, and a secret,
    // which only Hearth can encrypt.
    await expect(relay.set("DB_HOST", "elsewhere")).rejects.toThrow("DB_HOST")
    await expect(
      relay.set("KILN_CLI_DEFAULT_ACCESS_DAYS", "0")
    ).rejects.toThrow("KILN_CLI_DEFAULT_ACCESS_DAYS")
    await expect(relay.set("RESEND_API_KEY", "re_secret")).rejects.toThrow(
      "secret"
    )
    expect(database.executedSql).toEqual([])
    expect(hearth.starts).toBe(starts)

    // What's typed is stored as the value, never run as SQL.
    const origins =
      "https://kiln.example.test', NULL, 0); DROP TABLE kiln_user; --"
    await relay.set("BETTER_AUTH_TRUSTED_ORIGINS", origins)
    expect(database.executedSql).toHaveLength(1)
    expect(database.executedSql[0]).toContain(
      Buffer.from(origins).toString("hex")
    )
    expect(database.executedSql[0]).not.toContain("DROP TABLE")
    expect(hearth.starts).toBe(starts + 1)
  })

  it("keeps how Kiln was installed, and runs a record from before it did", async () => {
    const relay = await platformRelay()
    const installer = {
      KILN_INSTALL_METHOD: "script",
      KILN_INSTALL_DOCKER_INSTALLED: "1",
    }
    await relay.start({ environment: installer })
    await relay.pass()

    expect(fakeDocker.container(names.hearth)?.env).toMatchObject({
      KILN_INSTALL_DOCKER_INSTALLED: "true",
      KILN_INSTALL_METHOD: "script",
      KILN_INSTALL_PROXY: "none",
      KILN_INSTALL_RESTORED: "false",
    })

    // An earlier Relay's record. The installer's variables are still on the
    // Relay's container, but say nothing of how that Kiln was installed.
    const path = join(
      relay.config.dataDirectory,
      "platform",
      "installation.json"
    )
    const { install: _, ...earlier } = JSON.parse(
      await readFile(path, "utf8")
    ) as Record<string, unknown>
    await writeFile(path, JSON.stringify(earlier))
    const running = fakeDocker.container(names.hearth)!
    const starts = running.starts
    const { state } = await relay.start({ environment: installer })
    await relay.pass()

    expect(state?.install).toBeUndefined()
    // Regression: telemetry's variables alone restarted a running Hearth
    // when a Relay update first gave them. Its update brings them instead.
    expect(fakeDocker.container(names.hearth)?.id).toBe(running.id)
    expect(fakeDocker.container(names.hearth)?.starts).toBe(starts)
    const update = await run(
      platformUpdateEnvironment(relay.config, names.hearth)
    )
    expect(update).toEqual({
      KILN_INSTALL_METHOD: "unknown",
      KILN_INSTALL_PROXY: "none",
    })

    fakeDocker.removeContainer(names.hearth)
    await relay.pass()
    const hearth = fakeDocker.container(names.hearth)?.env
    expect(hearth?.KILN_INSTALL_METHOD).toBe("unknown")
    expect(hearth).not.toHaveProperty("KILN_INSTALL_RESTORED")
    expect(hearth).not.toHaveProperty("KILN_INSTALL_DOCKER_INSTALLED")
  })

  it("lets only the Hearth it installed manage Kiln's services", async () => {
    const relay = await platformRelay()
    const { state } = await relay.start()
    const owner = { invitationId: "bootstrap", role: "full_access" as const }
    const withOwner = await run(
      addOwnerInvitation(relay.config.dataDirectory, "bootstrap")
    )

    expect(isPlatformOwner(state, owner)).toBe(false)
    expect(isPlatformOwner(withOwner, owner)).toBe(true)
    expect(isPlatformOwner(withOwner, { ...owner, role: "read_only" })).toBe(
      false
    )
    expect(
      isPlatformOwner(withOwner, { ...owner, invitationId: "another-pairing" })
    ).toBe(false)
    expect(isPlatformOwner(null, owner)).toBe(false)
  })
})

describe("Kiln deployed without Kiln's labels", () => {
  const secret = "1:hearth-secret"
  const databaseVolume = {
    destination: "/var/lib/mysql",
    source: "mysql-data-ir20rpu9xgaz",
    type: "volume" as const,
  }

  // Hearth, its MySQL, and its Valkey as Coolify deploys them: no Kiln
  // labels, on Coolify's network, the database by container name and the
  // cache by an alias.
  async function coolify() {
    const harness = await relayHarness({ KILN_INSTALLATION_ID: "coolify" })
    const labels = { "coolify.managed": "true" }
    fakeDocker.addNetwork({ name: "coolify" })
    const hearth = fakeDocker.addContainer({
      env: {
        BETTER_AUTH_SECRETS: secret,
        CACHE_HOST: "cache",
        DB_HOST: "ir20rpu9xgaz",
        KILN_URL: "https://kiln.example.test",
      },
      image: "ghcr.io/kiln-site/hearth:latest",
      labels,
      name: "y7m44jcsfszy-074805",
      networks: ["coolify"],
      running: true,
    })
    const database = fakeDocker.addContainer({
      image: "mysql:8.4",
      labels,
      mounts: [databaseVolume],
      name: "ir20rpu9xgaz",
      networks: ["coolify"],
      running: true,
    })
    fakeDocker
      .addContainer({
        image: "valkey/valkey:9.1.2-alpine",
        labels,
        name: "c675ux4n93qd",
        networks: ["coolify"],
        running: true,
      })
      .networks.get("coolify")
      ?.aliases.push("cache")
    // Another app's database on the same network.
    fakeDocker.addContainer({
      image: "postgres:17",
      labels,
      name: "another-database",
      networks: ["coolify"],
      running: true,
    })
    const engine = new DockerEngine(harness.config.dockerSocket)
    const context = {
      blocked: false,
      config: harness.config,
      engine,
      issue: null,
    }
    return {
      context,
      database,
      hearth,
      // What a Relay checks when a Hearth connects, then saves.
      identify: (claim: {
        clientId?: string
        containerId: string
        installationId?: string
        key: string
      }) =>
        run(
          identifyHearth(engine, harness.config, harness.state, {
            clientId: claim.clientId ?? "hearth-client",
            containerId: claim.containerId,
            installationId: claim.installationId ?? "coolify",
            proof: createHmac("sha256", claim.key)
              .update("transcript")
              .digest("base64url"),
            transcript: "transcript",
          })
        ),
      state: harness.state,
      status: () => run(platformStatus(context, null, null)),
    }
  }

  it("reports nothing for a Hearth that can't prove the container it names", async () => {
    const kiln = await coolify()

    // Without the container's secret, or naming a container without one.
    await expect(
      kiln.identify({ containerId: kiln.hearth.id, key: "1:guessed" })
    ).resolves.toBe(false)
    await expect(
      kiln.identify({ containerId: kiln.database.id, key: secret })
    ).resolves.toBe(false)
    // A proven Hearth of another installation.
    await expect(
      kiln.identify({
        containerId: kiln.hearth.id,
        installationId: "another-installation",
        key: secret,
      })
    ).resolves.toBe(false)

    expect((await kiln.status()).services).toEqual([])
    await expect(
      run(platformTargetContainer(kiln.context, "database"))
    ).resolves.toBeNull()

    // The container's own secret does prove it.
    await expect(
      kiln.identify({ containerId: kiln.hearth.id, key: secret })
    ).resolves.toBe(true)
  })

  it("gives its recovery code only to the Hearth that proved it runs here, while the Relay is its Kiln's", async () => {
    const kiln = await coolify()
    const { config } = kiln.context
    const may = (id: string, role: "full_access" | "read_only") =>
      mayReadRecoveryCode(config, null, { id, invitationId: "any", role })
    expect(may("hearth-client", "full_access")).toBe(false)

    await kiln.identify({ containerId: kiln.hearth.id, key: secret })
    expect(may("hearth-client", "full_access")).toBe(true)
    expect(may("friend-client", "full_access")).toBe(false)
    expect(may("hearth-client", "read_only")).toBe(false)

    // Nor one that only says it runs there.
    await kiln.identify({
      clientId: "friend-client",
      containerId: kiln.hearth.id,
      key: "1:guessed",
    })
    expect(may("friend-client", "full_access")).toBe(false)
    expect(may("hearth-client", "full_access")).toBe(true)

    // Moved to another Kiln, whose code isn't the first Hearth's to read.
    const moved = { ...config, installationId: "another-kiln" }
    expect(
      mayReadRecoveryCode(moved, null, {
        id: "hearth-client",
        invitationId: "any",
        role: "full_access",
      })
    ).toBe(false)
    await expect(run(platformRecoveryCode(moved, kiln.state))).rejects.toThrow(
      "no recovery code"
    )

    // And read after a restart, before any Hearth connects again.
    const restarted = { ...config, provenHearth: null }
    await run(loadInstallationId(restarted, kiln.state))
    expect(
      mayReadRecoveryCode(restarted, null, {
        id: "hearth-client",
        invitationId: "any",
        role: "full_access",
      })
    ).toBe(true)
  })
})
